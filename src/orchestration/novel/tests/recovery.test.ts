import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelDesk } from '../desk';
import { BookEdit } from '../edit';
import { novelFingerprint } from '../format/schema';
import { NovelJournal } from '../journal';
import { readBook } from '../library';
import { currentNote } from '../model';
import { memoryDrive, testBook } from './memoryDrive';

for (const interrupt of [false, true]) {
	void test('手写保存到一半时继续打字，保留后输入的草稿' + (interrupt ? ' · 中断后核对' : ''), async () => {
		const base = testBook();
		const host = memoryDrive(base.files);
		const desk = await NovelDesk.open(host.drive, host.store, base.book.root);
		const change = host.drive.change.bind(host.drive);
		host.drive.change = async (...args) => {
			if (!host.writes()) {
				assert.ok(desk.journal.data.pending);
				assert.equal(desk.busy, false);
				desk.edit('premise', 'pitch', '林舟收');
				desk.edit('premise', 'pitch', '林舟收到怀表');
			}
			await change(...args);
		};
		desk.edit('premise', 'pitch', '林舟');
		if (interrupt) {
			host.failWrite(2);
			await assert.rejects(desk.flush(), /simulated/u);
			assert.equal(desk.busy, true);
			await desk.resolvePending('resume');
			assert.equal(desk.recovered, true);
			assert.equal(desk.pendingDrafts[0]?.value, '林舟收到怀表');
			await desk.resolveDraft('replace', desk.base);
		} else {
			await desk.flush();
			assert.equal(desk.pendingDrafts[0]?.value, '林舟收到怀表');
			await desk.flush();
		}
		assert.equal(currentNote(desk.base.book, 1)!.fields.pitch, '林舟收到怀表');
		assert.equal(desk.dirty, false);
		await desk.close();
	});
}

for (const reopen of [false, true]) {
	for (const action of ['keep', 'resume'] as const) {
		void test('手写中断后只有未完成项需要再次核对 ' + action + (reopen ? ' 重开' : ' 当前窗口'), async () => {
			const base = testBook();
			const host = memoryDrive(base.files);
			const root = base.book.root;
			const open = () => NovelDesk.open(host.drive, host.store, root);
			const second = async () => currentNote((await readBook(host.drive, root)).book, 2)!.fields.synopsis;
			let desk = await open();
			desk.edit('premise', 'pitch', '已完成的一句话');
			desk.edit('synopsis', 'synopsis', '尚未写入的梗概');
			host.failWrite(2);
			await assert.rejects(desk.flush(), /simulated/u);
			assert.ok(desk.journal.data.pending);
			if (reopen) {
				await desk.close();
				desk = await open();
			}
			await desk.resolvePending(action);
			assert.equal(desk.journal.data.pending, undefined);
			assert.equal(currentNote(desk.base.book, 1)!.fields.pitch, '已完成的一句话');
			if (action === 'keep') {
				assert.equal(desk.recovered, true);
				assert.deepEqual(desk.pendingDrafts.map(d => d.field), ['synopsis']);
				await assert.rejects(desk.flush(), /核对草稿/u);
				await assert.rejects(desk.sync(), /核对草稿/u);
				await desk.close();
				assert.equal(await second(), '');
				desk = await open();
				assert.equal(desk.recovered, true);
				await desk.resolveDraft(reopen ? 'discard' : 'retry');
			}
			assert.equal(desk.save, 'saved');
			assert.equal(desk.dirty, false);
			assert.equal(desk.recovered, false);
			assert.deepEqual(host.storage.recovery, []);
			assert.equal(await second(), reopen && action === 'keep' ? '' : '尚未写入的梗概');
			await desk.close();
		});
	}
}

void test('撤销两个人物仅完成一半，保留后仍可追溯、保护并撤销剩余一人', async () => {
	const base = testBook();
	const {root, id} = base.book;
	const host = memoryDrive(base.files);
	const open = () => new NovelJournal(root, host.drive, host.store(root, id, 'journal'));
	const journal = open();
	const edit = new BookEdit(base);
	const people = ['林舟', '沈青'].map(name => edit.add('person', {name}));
	const {batch} = edit.plan('采纳两人', {card: 'card', branch: 0, rows: people.map((person, index) => ({
		index, id: person.id, field: 'name', path: person.path, hash: novelFingerprint(person.fields.name!),
	}))});
	await journal.commit(batch);
	// The inverse restores metadata, removes one person, then stops before removing the other.
	host.failWrite(host.writes() + 3);
	await assert.rejects(journal.undo(batch.id), /simulated/u);
	assert.deepEqual(await journal.checkpoints(), ['after', 'after', 'before']);
	await journal.keepWritten();
	const reopened = open();
	await reopened.load();
	const remaining = people.filter(person => host.files.has(person.path));
	assert.equal(remaining.length, 1);
	const path = remaining[0]!.path;
	const receipt = reopened.data.accepted.find(a => a.commit === batch.id);
	assert.deepEqual(receipt?.rows.map(r => r.path), [path]);
	assert.deepEqual(reopened.data.recent.find(b => b.id === batch.id)?.changes.map(c => c.path), [path]);
	const original = host.files.get(path)!;
	host.files.set(path, original + '\n作者补写');
	await assert.rejects(reopened.undo(batch.id), /已在其他/u);
	assert.equal(host.files.get(path), original + '\n作者补写');
	host.files.set(path, original);
	await reopened.undo(batch.id);
	assert.equal(reopened.data.accepted.length, 0);
	assert.deepEqual(host.files, base.files);
});

void test('撤销重命名在恢复原文后中断，再次撤销只移动文件且不重复改写', async () => {
	const base = testBook();
	const {root, id} = base.book;
	const host = memoryDrive(base.files);
	const journal = new NovelJournal(root, host.drive, host.store(root, id, 'journal'));
	const edit = new BookEdit(base);
	const chapter = currentNote(base.book, 10)!;
	edit.field(chapter.id, 'name', '第一章');
	edit.field(chapter.id, 'body', '林舟收到怀表。');
	const {batch} = edit.plan('改名和写稿');
	const move = batch.changes.find(item => item.to)!;
	await journal.commit(batch);
	host.failWrite(host.writes() + batch.changes.length + 1);
	await assert.rejects(journal.undo(batch.id), /simulated/u);
	assert.ok((await journal.checkpoints()).includes('patched'));
	await journal.keepWritten();
	assert.equal(host.files.get(move.to!), move.before);
	assert.equal(host.files.has(move.path), false);
	const writes = host.writes();
	await journal.undo(batch.id);
	assert.equal(host.writes(), writes + 1);
	assert.deepEqual(host.files, base.files);
});
