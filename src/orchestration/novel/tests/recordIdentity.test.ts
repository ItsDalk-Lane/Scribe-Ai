import test from 'node:test';
import assert from 'node:assert/strict';
import { BookEdit } from '../edit';
import { readMarkdown } from '../format/markdown';
import { novelFingerprint } from '../format/schema';
import { fromFiles, type Snapshot } from '../library';
import { notesOf } from '../model';
import { memoryKeys, recordIsCurrent, recordKnownBy } from '../records';
import { testBook } from './memoryDrive';

function example(knownBy = '林舟、沈青') {
	const initial = new BookEdit(testBook());
	initial.add('person', {name: '林舟'}, 'lin');
	initial.add('person', {name: '沈青'}, 'shen');
	initial.field(notesOf(initial.book, 'chapter')[0]!.id, 'body', '午夜，林舟和沈青打开了密室。');
	const edit = new BookEdit(initial.plan('建立角色与章节').final);
	const chapter = notesOf(edit.book, 'chapter')[0]!;
	edit.add('memory', {summary: '打开密室', evidence: '林舟和沈青打开了密室', knownBy,
		sourceVersion: chapter.version, confirmed: 'true'}, 'secret', chapter.id);
	return edit.plan('确认记录').final;
}

const record = (snapshot: Snapshot) => notesOf(snapshot.book, 'memory')[0]!;
const knows = (source: Snapshot, id: string) => recordKnownBy(source.book, record(source), id);

void test('人物改名后，旧姓名的新人物不会收到原角色的情报，其他知情人不受影响', () => {
	const original = example();
	const note = record(original);
	const saved = original.files.get(note.path)!;
	assert.deepEqual(readMarkdown(saved).values['scribe-witnesses'], [['lin', '林舟'], ['shen', '沈青']]);
	assert.equal(knows(original, 'lin'), true);
	const edit = new BookEdit(original);
	edit.field('lin', 'name', '林远');
	edit.add('person', {name: '林舟'}, 'other');
	const moved = edit.plan('改名及新增同名人物').final;
	const reopened = fromFiles(moved.book.root, moved.files);
	assert.equal(knows(reopened, 'lin'), true);
	assert.equal(knows(reopened, 'other'), false);
	assert.equal(knows(reopened, 'shen'), true);
	assert.equal(reopened.files.get(note.path), saved);
	const recheck = new BookEdit(reopened);
	recheck.field('secret', 'confirmed', 'true');
	assert.throws(() => recheck.plan('原姓名重用'), /知情角色/u);
	recheck.field('secret', 'knownBy', '林远、沈青');
	const fixed = recheck.plan('用新名确认').final;
	assert.equal(knows(fixed, 'lin'), true);
	assert.equal(knows(fixed, 'other'), false);
});

void test('未识别姓名不自动授权后来新增的人物，知情身份被直接改写会暂停使用', () => {
	const original = example('林舟、未登场');
	const edit = new BookEdit(original);
	edit.add('person', {name: '未登场'}, 'other');
	const next = edit.plan('补充人物').final;
	assert.equal(knows(next, 'other'), false);
	assert.equal(knows(next, 'lin'), true);
	const note = record(next);
	const changed = new Map(next.files);
	const raw = readMarkdown(changed.get(note.path)!);
	changed.set(note.path, raw.write({'scribe-witnesses': [['other', '未登场']]}, raw.body));
	const modified = fromFiles(next.book.root, changed);
	assert.equal(recordIsCurrent(modified.book, record(modified)), false);
	assert.equal(knows(modified, 'other'), false);
});

void test('确认时有同名人物或知情对象未明确，姓名后来唯一也需重核后才能使用', () => {
	const original = example('沈青');
	const edit = new BookEdit(original);
	edit.add('person', {name: '林舟'}, 'other');
	edit.add('person', {name: '未明确'}, 'unconfirmed');
	edit.field('secret', 'knownBy', '林舟、未明确、沈青');
	edit.field('secret', 'confirmed', 'true');
	const checked = edit.plan('核对多名角色').final;
	assert.equal(knows(checked, 'shen'), true);
	assert.equal(knows(checked, 'unconfirmed'), false);
	const change = new BookEdit(checked);
	change.field('other', 'name', '林远');
	const revised = change.plan('解决重名').final;
	assert.equal(knows(revised, 'lin'), false);
	assert.equal(knows(revised, 'other'), false);
	const confirm = new BookEdit(revised);
	confirm.field('secret', 'confirmed', 'true');
	const final = confirm.plan('作者再次确认').final;
	assert.equal(knows(final, 'lin'), true);
	assert.equal(knows(final, 'other'), false);
});

void test('旧记录仍可阅读，作者明确重新确认后才能用于人物视点', () => {
	const original = example('林舟');
	const note = record(original);
	const raw = readMarkdown(original.files.get(note.path)!);
	const oldDigest = novelFingerprint(JSON.stringify([note.id, note.links.chapters, note.fields.sourceVersion,
		...memoryKeys.map(k => note.fields[k] ?? '')]));
	const old = raw.write({'scribe-confirmed': oldDigest}, raw.body).replace(/^scribe-witnesses: .*\n/mu, '');
	const files = new Map(original.files).set(note.path, old);
	const legacy = fromFiles(original.book.root, files);
	assert.equal(recordIsCurrent(legacy.book, record(legacy)), true);
	assert.equal(knows(legacy, 'lin'), false);
	const edit = new BookEdit(legacy);
	edit.field('secret', 'confirmed', 'true');
	const restored = edit.plan('核对证据并确认').final;
	assert.equal(knows(restored, 'lin'), true);
	assert.equal(knows(restored, 'shen'), false);
	assert.equal(readMarkdown(restored.files.get(note.path)!).body, raw.body);
});
