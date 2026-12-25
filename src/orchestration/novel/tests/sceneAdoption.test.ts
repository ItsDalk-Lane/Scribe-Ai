import test from 'node:test';
import assert from 'node:assert/strict';
import { planAdoption } from '../adopt';
import { planTargets } from '../ai/targets';
import { sceneReference, type NovelCard, type SceneChoice, type SceneRelation } from '../cards';
import { NovelDesk } from '../desk';
import { BookEdit } from '../edit';
import { readMarkdown } from '../format/markdown';
import { relationKeys } from '../format/schema';
import { fromFiles } from '../library';
import { currentNote, linkedScenes, type NovelNote } from '../model';
import { memoryDrive, testBook } from './memoryDrive';

function setup(existing = false) {
	const edit = new BookEdit(testBook());
	const a = edit.add('person', {name: '林舟'}), b = edit.add('person', {name: '林舟'});
	const guard = edit.add('person', {name: '沈青'});
	const place = edit.add('world', {kind: '地点', name: '钟楼'});
	const time = edit.add('world', {kind: '时间', name: '子夜'});
	const first = currentNote(edit.book, 10)!;
	const next = edit.add('chapter', {name: '第二章'});
	const scene = edit.add('scene', {name: '旧场景', cast: '林舟', time: '子夜', place: '钟楼'});
	edit.link(scene.id, 'pov', [guard.id]);
	edit.link(scene.id, 'chapters', [first.id]);
	const {final: base} = edit.plan('准备作品');
	const note = (item: NovelNote) => base.book.notes.find(n => n.id === item.id)!;
	const request = {step: 8, mode: 'full', ...(existing ? {noteId: scene.id} : {newCount: 2})} as const;
	const {targets} = planTargets(base.book, request);
	const owners = [...new Set(targets.map(t => t.noteId))];
	const values: Record<string, string> = {pov: '林舟', cast: '林舟', time: '子夜', place: '钟楼', events: '收到来信'};
	const rows = targets.map(target => ({...target, value: values[target.field] || target.field + owners.indexOf(target.noteId)}));
	const card: NovelCard = {id: 'card', session: 's', bookId: base.book.id, request, status: 'complete', started: 1,
		model: 'test', receiver: 'local', inputTokens: 0, sources: [], omitted: [], text: '', branch: 0, alts: [{label: '', rows}]};
	function map(key: SceneRelation, notes: NovelNote[], index = 0): SceneChoice {
		const sceneId = owners[index]!;
		const owner = base.book.notes.find(n => n.id === sceneId);
		return {sceneId, path: owner?.path, version: owner?.version, key,
			index: rows.findIndex(r => r.noteId === sceneId && (key === 'chapters' || r.field === key)),
			targets: notes.map(n => sceneReference(note(n)))};
	}
	function pick(...keys: string[]) {
		return {0: rows.flatMap((r, i) => r.noteId === owners[0] && keys.includes(r.field) ? [i] : [])};
	}
	const id = owners[0]!;
	return {base, id, card, map, pick, a, b, guard, place, time, first, next, rows, owners};
}

void test('新场景的关联由作者选定，同名人物按身份写入并随卡片重开、撤销', async () => {
	const {base, id, card, pick, map, b, guard, place, time, next, owners} = setup();
	card.selected = pick('name', 'pov', 'cast', 'time', 'place');
	const plain = planAdoption(base, card, []);
	assert.deepEqual(currentNote(plain.final.book, 8, id)!.links, {});
	const host = memoryDrive(base.files);
	const open = () => NovelDesk.open(host.drive, host.store, base.book.root);
	const desk = await open();
	desk.putCard(card);
	desk.patchCard(card.id, {sceneLinks: {0: [
		map('pov', [b]), map('cast', [b, guard]), map('time', [time]), map('place', [place]),
		map('chapters', [next]), map('chapters', [next], 1),
	]}});
	await desk.close();
	const restored = await open();
	const saved = restored.state.cards[0]!;
	const {preview} = planAdoption(restored.base, saved, []);
	assert.notEqual(preview.digest, plain.preview.digest);
	assert.match(preview.changed.join(' '), /林舟、沈青/u);
	await assert.rejects(restored.accept(card.id, plain.preview.digest), /变化/u);
	await restored.accept(card.id, preview.digest);
	const book = restored.book;
	const accepted = currentNote(book, 8, id)!;
	assert.deepEqual(accepted.links, {pov: [b.id], cast: [b.id, guard.id], time: [time.id], place: [place.id], chapters: [next.id]});
	assert.equal(accepted.fields.cast, '林舟、沈青');
	assert.equal(book.notes.some(n => n.id === owners[1]), false);
	assert.deepEqual(linkedScenes(book, next.id).map(n => n.id), [id]);
	const receipts = restored.journal.data.accepted;
	const further = planAdoption(restored.base, {...saved, selected: pick('events')}, receipts);
	assert.deepEqual(currentNote(further.final.book, 8, id)!.links, accepted.links);
	await restored.undo(receipts[0]!.commit);
	assert.equal(restored.book.notes.some(n => n.id === id), false);
	await restored.close();
});

void test('旧场景只修改勾选字段，已有绑定需要明确处理，章节只追加', () => {
	const {base, id, card, pick, map, b, guard, next, first, time, place} = setup(true);
	card.selected = pick('pov');
	assert.throws(() => planAdoption(base, card, []), /已有绑定/u);
	card.sceneLinks = {0: [map('pov', [])]};
	const plain = planAdoption(base, card, []);
	assert.match(plain.preview.changed.join(' '), /解除/u);
	assert.equal(currentNote(plain.final.book, 8, id)!.links.pov, undefined);
	card.selected = pick('name', 'cast', 'time', 'place');
	card.sceneLinks = {0: [map('pov', [b]), map('cast', [b]), map('time', [time]), map('place', [place]), map('chapters', [next])]};
	const plan = planAdoption(base, card, []);
	const scene = currentNote(plan.final.book, 8, id)!;
	assert.deepEqual(scene.links.pov, [guard.id]);
	assert.deepEqual(scene.links.cast, [b.id]);
	assert.deepEqual(scene.links.chapters, [first.id, next.id]);
	assert.match(plan.preview.changed.join(' '), /自由文字/u);
	assert.deepEqual([scene.fields.cast, scene.fields.time, scene.fields.place], ['林舟', '子夜', '钟楼']);
	const manual = new BookEdit(base);
	manual.link(id, 'cast', [b.id]);
	const result = currentNote(manual.plan('明确选择同名角色').final.book, 8, id)!;
	assert.deepEqual(result.links.cast, [b.id]);
	assert.equal(result.fields.cast, '林舟');
});

void test('选择后目标改名、移动、同名换人、跨场景、跨字段、错误类型和缺少新场景名称均阻止误写', () => {
	const {base, card, map, pick, a, b, place, time, owners} = setup();
	const valid = map('pov', [b]);
	card.selected = pick('pov');
	card.sceneLinks = {0: [valid]};
	assert.throws(() => planAdoption(base, card, []), /名称/u);
	card.selected = pick('name', 'pov');
	const original = planAdoption(base, card, []);
	for (const invalid of [map('pov', [b, a]), map('pov', [place]), map('pov', [time]),
		{...valid, sceneId: owners[1]!}, {...valid, key: 'cast' as const},
		{...valid, targets: [{...valid.targets[0]!, id: a.id}]}]) {
		assert.throws(() => planAdoption(base, {...card, sceneLinks: {0: [invalid]}}, []), /关联|选择/u);
	}
	assert.notEqual(planAdoption(base, {...card, sceneLinks: {0: [map('pov', [a])]}}, []).preview.digest, original.preview.digest);
	for (const rename of [true, false]) {
		const edit = new BookEdit(base);
		if (rename) edit.field(b.id, 'name', '改名');
		else edit.move(b.id, b.path.replace(/\.md$/u, '移动.md'));
		assert.throws(() => planAdoption(edit.plan('修改目标').final, card, []), /关联对象/u);
	}
});

void test('模型正文中的双链不能代替点选，绑定不跨方案，选择后原场景变动会阻止采纳', () => {
	const {base, id, card, map, pick, a} = setup(true);
	card.selected = pick('cast');
	const cast = map('cast', [a]);
	const direct = '[[' + a.path.slice(0, -3) + '|林舟]]';
	assert.throws(() => planAdoption(base, {...card, edits: {0: {[cast.index]: direct}}}, []), /关联/u);
	card.sceneLinks = {0: [cast]};
	card.alts.push(structuredClone(card.alts[0]!));
	const other = planAdoption(base, {...card, branch: 1, selected: {1: pick('cast', 'events')[0]}}, []);
	assert.equal(currentNote(other.final.book, 8, id)!.links.cast, undefined);
	const editor = new BookEdit(base);
	editor.field(id, 'events', '新增未核对的情节');
	assert.throws(() => planAdoption(editor.plan('改动场景').final, card, []), /场景有变化/u);
});

void test('未登记的外部链接在无关字段采纳后保留，明确覆盖其文字时预警', () => {
	const {base, id, card, pick, map, a} = setup(true);
	const path = currentNote(base.book, 8, id)!.path;
	const files = new Map(base.files);
	const source = readMarkdown(files.get(path)!);
	files.set(path, source.write({[relationKeys.cast]: ['[[外部资料/同名人|林舟]]']}, source.body));
	const external = fromFiles(base.book.root, files);
	card.selected = pick('events');
	assert.match(planAdoption(external, card, []).final.files.get(path)!, /外部资料\/同名人/u);
	card.selected = pick('cast');
	card.edits = {0: {[map('cast', [a]).index]: '另一名角色'}};
	const replacement = planAdoption(external, card, []);
	assert.match(replacement.preview.changed.join(' '), /未识别的链接/u);
	assert.doesNotMatch(replacement.final.files.get(path)!, /外部资料\/同名人/u);
});
