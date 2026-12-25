import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';
import { ChangeSet } from '@codemirror/state';
import type { App } from 'obsidian';
import type { ModelRequest, ModelResponse, ModelService, ModelStream, ScribeSettings } from '../../types';
import { annotationNote, annotationReceiver, annotationRequest, streamAnnotation } from '../annotations/generate';
import { annotationBlock, contextOf, followsEdit, inLines, lineOffsets, locateAll, locateRecord, markdownPlain, sectionAround, similarity, trimRange } from '../annotations/locate';
import { AnnotationFailure, annotationTime, type Annotation } from '../annotations/model';
import { normalizeAnnotationSettings } from '../annotations/settings';
import { createAnnotations } from '../annotations/service';
import { createAnnotationStore } from '../annotations/store';
import { normalizeSettings } from '../settings/defaults';

function make(overrides: Partial<Annotation> = {}): Annotation {
	return { id: 'a1', kind: 'comment', path: 'note.md', original: '原文', quote: '原文', plain: '原文', before: '', after: '',
		from: 0, to: 2, body: '批注内容', createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, ...overrides };
}

/** 在文档里创建一条批注，并按创建时的位置与前后文填好记录。 */
function placed(doc: string, quote: string, index = 0, overrides: Partial<Annotation> = {}): Annotation {
	let from = -1;
	for (let n = 0; n <= index; n++) from = doc.indexOf(quote, from + 1);
	assert.ok(from >= 0, '找不到引文：' + quote);
	return make({ original: quote, quote, from, to: from + quote.length, ...contextOf(doc, from, from + quote.length), ...overrides });
}

void test('annotation settings fall back to defaults for invalid colours and incomplete models', () => {
	assert.deepEqual(normalizeAnnotationSettings(undefined), { commentColor: '#086ddd', remarkColor: '#ec7500', sendWithNotes: true });
	assert.deepEqual(normalizeAnnotationSettings({ commentColor: 'red', remarkColor: '#EC7500', sendWithNotes: false, model: { providerId: 'p' } }),
		{ commentColor: '#086ddd', remarkColor: '#ec7500', sendWithNotes: false });
	assert.deepEqual(normalizeAnnotationSettings({ model: { providerId: 'p', model: 'm' } }).model, { providerId: 'p', model: 'm' });
	assert.deepEqual(normalizeSettings(null).annotations, { commentColor: '#086ddd', remarkColor: '#ec7500', sendWithNotes: true });
	assert.equal(annotationTime(new Date(2026, 11, 5, 10, 15, 36).getTime()), '2026/12/5 10:15:36');
	assert.equal(annotationTime(new Date(2026, 0, 15, 9, 2, 4).getTime()), '2026/1/15 09:02:04');
	assert.equal(similarity('提升了三成', '提升了三成'), 1);
	assert.equal(similarity('好', '坏'), 0);
	assert.equal(similarity('提升了三成', '提升了四成'), 0.8);
	assert.equal(similarity('提升了三成', '完全是另一段文字'), 0);
	assert.equal(trimRange('  hello world  ', 0, 17).from, 2);
	assert.equal(trimRange('  hello world  ', 0, 17).to, 13);
	assert.equal(markdownPlain('**加粗**与[[笔记|别名]]、[链接](https://a.test)和`代码`'), '加粗与别名、链接和代码');
	assert.equal(markdownPlain('- 列表项\n> 引用'), '列表项\n引用');
});

void test('locating checks the position first, then unique and repeated quotes, and keeps ambiguous ones lost', () => {
	const doc = '开头。发布流程从五步压缩到两步。中间还有别的。暂时不能下结论。结尾。';
	const record = placed(doc, '五步压缩到两步');
	assert.deepEqual(locateRecord(doc, record), { from: record.from, to: record.to, how: 'position', score: 1 });
	// 前面插入了文字：位置对不上，但引文只有一处且前后文对得上，采用新位置。
	const moved = '新开头。\n\n' + doc;
	const [afterInsert] = locateAll(moved, [record]);
	assert.equal(afterInsert?.from, record.from + 6);
	assert.equal(afterInsert?.lost, undefined);
	// 同一句话出现两次：按前后文挑出原来那一处；没有前后文可依据时保持失联。
	const twice = '重复的句子。中间文字。重复的句子。';
	const first = placed(twice, '重复的句子', 0), second = placed(twice, '重复的句子', 1);
	assert.equal(locateRecord(twice, first)?.from, 0);
	assert.equal(locateRecord(twice, second)?.from, twice.lastIndexOf('重复'));
	const [vague] = locateAll(twice, [make({ quote: '重复的句子', original: '重复的句子' })]);
	assert.equal(vague?.lost, true);
	// 唯一一处但前后文完全对不上：失联；只有一侧对不上时仍然采用。
	const unrelated = { before: '毫不相干的前文', after: '毫无关系的后文' };
	assert.equal(locateRecord(twice, placed(twice, '中间文字', 0, unrelated)), undefined);
	assert.equal(locateRecord(twice, placed(twice, '中间文字', 0, { ...unrelated, after: '。重复的句子。' }))?.how, 'search');
	// 同类型的两条批注落在同一段文字上：一律不挂载。评论与备注可以落在同一段文字上。
	const [one, two] = locateAll(doc, [record, { ...record, id: 'a2' }]);
	assert.equal(one?.lost, true);
	assert.equal(two?.lost, true);
	assert.deepEqual(locateAll(doc, [record, { ...record, id: 'r1', kind: 'remark' }]).map(item => item.lost), [undefined, undefined]);
	// 原文被改了一个字：按模糊匹配跟随，位置落在改过的文字上，当前引文不回写。
	const fuzzyDoc = '前面的文字。这里的“三成”缺少统计口径，需要补充。后面的文字。';
	const fuzzy = placed(fuzzyDoc, '“三成”缺少统计口径');
	const [followed] = locateAll(fuzzyDoc, [{ ...fuzzy, quote: '“三成”缺少统计囗径' }]);
	assert.equal(followed?.fuzzy, true);
	assert.equal(fuzzyDoc.slice(followed.from, followed.to), '“三成”缺少统计口径');
	// 原文找不到：失联，失联图标停在最后已知的位置，不超出文档。
	const [stray] = locateAll(doc, [make({ quote: '不存在的内容', original: '不存在的内容', from: 500, to: 506 })]);
	assert.deepEqual([stray?.lost, stray?.from], [true, doc.length]);
});

void test('locating tolerates different line breaks while positions stay in the original text', () => {
	const doc = '第一行。\r\n引文在这里。\r\n最后一行。';
	assert.equal(locateAll(doc, [placed(doc, '引文在这里')])[0]?.lost, undefined);
	// 存下的引文用 LF：第一遍按原文比较，失败后统一换行符再比一遍。
	const [lf] = locateAll(doc, [make({ quote: '。\n引文', original: '。\n引文', from: 0, to: 4 })]);
	assert.deepEqual([lf?.lost, doc.slice(lf!.from, lf!.to)], [undefined, '。\r\n引文']);
});

void test('the editor tracks edits: outside insertions shift, small changes follow, deletions lose and replacements relocate', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotations-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const service = createAnnotations({ vault: {} } as unknown as App, normalizeSettings(null), path.join(dir, 'annotations.json'));
	t.after(() => service.dispose());
	assert.equal(await service.load(), true);
	const doc = '第一段：发布流程从五步压缩到两步。\n\n第二段：完成率提升了三成。\n\n第三段。';
	const record = service.create({ ...placed(doc, '提升了三成'), kind: 'comment', path: 'note.md', body: '建议补充统计口径' });
	const start = record.from;
	const swap = (from: number, to: number, insert: string) => ({ doc: doc.slice(0, from) + insert + doc.slice(to), changes: ChangeSet.of({ from, to, insert }, doc.length).desc });
	// 范围外插入：只平移。
	const leading = swap(0, 0, '新开头。\n\n');
	assert.equal(service.resolve('note.md', leading.doc, leading.changes)[0]?.from, start + 6);
	const trailing = swap(doc.indexOf('第三段'), doc.indexOf('第三段'), '插入。');
	assert.deepEqual(service.resolve('note.md', trailing.doc, trailing.changes).map(({ from, to }) => [from, to]), [[start, start + 5]]);
	// 改了错字：跟随，当前引文更新，原始引文保留。
	const typo = swap(start + 3, start + 4, '四');
	assert.deepEqual(service.resolve('note.md', typo.doc, typo.changes).map(item => item.fuzzy), [undefined]);
	assert.deepEqual([record.quote, record.original], ['提升了四成', '提升了三成']);
	// 整段删除：失联，批注保留。
	const removed = swap(start, start + 5, '');
	assert.deepEqual(service.resolve('note.md', removed.doc, removed.changes).map(item => item.lost), [true]);
	assert.equal(service.recordsOf('note.md').length, 1);
	// 大部分被替换：失联，即使周边文字没变。
	const replaced = swap(start, start + 5, '完全不同的一句话');
	assert.deepEqual(service.resolve('note.md', replaced.doc, replaced.changes).map(item => item.lost), [true]);
	// 整篇被替换：丢弃映射，按找回顺序整体重新定位，原文还在就找回。
	const elsewhere = '完全不同的开头。\n\n' + doc.slice(doc.indexOf('第二段')).replace('三成', '四成') + '\n\n新的结尾。';
	const [found] = service.resolve('note.md', elsewhere);
	assert.deepEqual([found?.lost, found?.from, found?.record.quote], [undefined, elsewhere.indexOf('提升了四成'), '提升了四成']);
	// 直接调用的单条映射：删得只剩空白算失联。
	const single = placed(doc, '第三段');
	const blanked = doc.replace('第三段', '  ');
	assert.equal(followsEdit(single, blanked, ChangeSet.of({ from: single.from, to: single.to, insert: '  ' }, doc.length).desc), false);
	const sectioned = '# 标题\n\n正文一\n\n## 小节\n\n正文二\n\n# 另一个\n';
	assert.deepEqual(sectionAround(sectioned, 9), { from: 0, to: 23 });
	assert.deepEqual(sectionAround(sectioned, 21), { from: 11, to: 23 });
	assert.deepEqual(lineOffsets('a\nbb\nccc'), [0, 2, 5]);
	assert.equal(inLines({ from: 3, to: 4 }, [2, 2], lineOffsets('a\nbb\nccc')), true);
	assert.equal(inLines({ from: 3, to: 4 }, [1, 1], lineOffsets('a\nbb\nccc')), false);
	// 失联批注是空范围：落在行首也算在这一行里，不算在上一行。
	assert.equal(inLines({ from: 2, to: 2 }, [2, 2], lineOffsets('a\nbb\nccc')), true);
	assert.equal(inLines({ from: 2, to: 2 }, [1, 1], lineOffsets('a\nbb\nccc')), false);
});

void test('the chat block lists annotations in document order, only those on referenced lines, and marks lost ones', () => {
	const doc = '发布流程从五步压缩到两步。\n\n完成率提升了三成。\n\n暂时不能下结论。';
	const a = placed(doc, '提升了三成'), b = placed(doc, '五步压缩到两步', 0, { kind: 'remark' });
	const lost = make({ quote: '早已删除的原文', original: '早已删除的原文', from: 3, to: 12 });
	const block = annotationBlock(doc, [a, b, lost])!;
	assert.equal(block.split('\n')[0], 'Note annotations "note.md"');
	const entries = block.split('\n').slice(1).map(row => JSON.parse(row) as { kind: string; status: string; quote: string; body: string });
	assert.deepEqual(entries.map(item => item.kind), ['comment', 'remark', 'comment']);
	assert.equal(entries[2]?.quote, '提升了三成');
	assert.equal(entries[2]?.body, '批注内容');
	assert.equal(entries[0]?.status, 'detached');
	assert.equal(entries[0]?.quote, '早已删除的原文');
	assert.equal(annotationBlock(doc, [a], [1, 2]), undefined);
	assert.equal(annotationBlock(doc, [a], [3, 3])!.includes('提升了三成'), true);
	assert.equal(annotationBlock(doc, []), undefined);
});

void test('a referenced line never carries a crossing, lost or approximate annotation or an outside heading', () => {
	const doc = '# 私有标题\r\n允许的第一行\r第二行边界标记';
	const cross = placed(doc, '第一行\r第二行边界标记');
	const inside = placed(doc, '允许的第一行', 0, { id: 'inside' });
	const lost = make({ from: inside.from, quote: '已消失', original: '旧版范围外文字' });
	const block = annotationBlock(doc, [cross, { ...inside, kind: 'remark' }, lost], [2, 2])!;
	assert.ok(block.includes('允许的第一行'));
	assert.doesNotMatch(block, /第二行边界标记|旧版范围外文字|私有标题/u);
});

void test('applying a comment to the second identical passage preserves its identity after reopening', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotation-edit-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'annotations.json');
	const settings = normalizeSettings(null);
	const app = { vault: {} } as App;
	const service = createAnnotations(app, settings, file);
	t.after(() => service.dispose());
	await service.load();
	const quote = '阶段目标待确认。', doc = '## 乙组\n' + quote + '\n## 丙组\n' + quote;
	const record = service.create(placed(doc, quote, 1));
	const block = (await service.block(record.path, doc))!;
	const key = /"annotation_key":"([^"]+)"/u.exec(block)?.[1];
	assert.ok(key);
	assert.ok(block.includes('丙组'));
	const change = service.prepareEdit(record.path, doc, key, quote, '周五提交复盘。');
	assert.equal(change.after, '## 乙组\n' + quote + '\n## 丙组\n周五提交复盘。');
	change.verify();
	assert.ok(change.reason.includes('丙组') && change.reason.includes('line 4'));
	// 改动前一节的长度、不改变此批注依据时，下一项同批调用仍能命中。
	assert.equal(service.prepareEdit(record.path, '新增前言\n' + doc, key, quote, '周五提交复盘。').after, '新增前言\n' + change.after);
	assert.equal(record.quote, quote);
	const revision = change.after.replace('周五提交复盘。', '周六交初稿。');
	assert.equal(await change.commit('另一处修改\n' + revision), false);
	assert.equal(record.applied, undefined);
	assert.equal(await change.commit(revision), true);
	const reopened = createAnnotations(app, settings, file);
	t.after(() => reopened.dispose());
	await reopened.load();
	const saved = reopened.recordsOf(record.path)[0]!;
	assert.equal(saved.original, quote);
	assert.equal(saved.quote, '周六交初稿。');
	assert.equal(saved.applied, true);
	assert.equal(locateAll(revision, [saved])[0]?.from, revision.lastIndexOf(saved.quote));
	assert.throws(() => reopened.prepareEdit(record.path, revision, key, quote, '错误'), /annotation/iu);
});

void test('changing a pending annotation or disabling sharing invalidates its write and leaves both original passages intact', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-pending-comment-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const settings = normalizeSettings(null);
	const store = createAnnotations({ vault: {} } as App, settings, path.join(dir, 'store.json'));
	t.after(() => store.dispose());
	await store.load();
	const doc = '## 第一节\n旧句。\n## 第二节\n旧句。', record = store.create({ ...placed(doc, '旧句。', 1), repeatCount: 2 });
	const key = /"annotation_key":"([^"]+)"/u.exec((await store.block(record.path, doc))!)![1]!;
	const change = store.prepareEdit(record.path, doc, key, record.quote, '新句。');
	assert.ok(locateAll(change.after, [record])[0]?.lost);
	settings.annotations = { ...normalizeAnnotationSettings(undefined), sendWithNotes: false };
	assert.throws(change.verify, /changed/iu);
	settings.annotations.sendWithNotes = true;
	store.save(record, '现在改成另一项要求。');
	assert.throws(change.verify, /changed/iu);
	assert.throws(() => store.prepareEdit(record.path, doc, key, record.quote, '新句。'), /annotation/iu);
	assert.equal(record.applied, undefined);
});

void test('the annotation file loads lazily, recovers old records, never overwrites broken data and renames idempotently', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotations-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'annotations.json');
	const store = createAnnotationStore(file);
	t.after(() => store.dispose());
	assert.equal(await store.load(), true);
	assert.equal(await readFile(file, 'utf8').then(() => true, () => false), false);
	const base = { kind: 'comment' as const, path: 'a/b.md', original: '引文', quote: '引文', plain: '引文', before: '', after: '', from: 0, to: 2, body: '内容' };
	const first = store.add(base);
	store.add({ ...base, path: 'a/c/d.md' });
	assert.equal(store.rename('a', 'z'), true);
	assert.equal(store.rename('a', 'z'), false);
	await store.flush();
	const saved = JSON.parse(await readFile(file, 'utf8')) as { version: number; annotations: Annotation[] };
	assert.equal(saved.version, 1);
	assert.deepEqual(saved.annotations.map(item => item.path), ['z/b.md', 'z/c/d.md']);
	// 失联等内存状态不进文件。
	first.lost = true;
	store.commit();
	await store.flush();
	assert.equal((JSON.parse(await readFile(file, 'utf8')) as { annotations: Annotation[] }).annotations[0]?.lost, undefined);
	// 没有变化时不改写文件：手工排版的旧文件保持原样。
	await writeFile(file, JSON.stringify({ version: 1, annotations: [{ kind: 'remark', path: '旧.md', original: '旧原文' }] }));
	const compact = await readFile(file, 'utf8');
	const again = createAnnotationStore(file);
	t.after(() => again.dispose());
	assert.equal(await again.load(), true);
	assert.equal(again.recordsOf('旧.md')[0]?.quote, '旧原文');
	assert.ok(again.recordsOf('旧.md')[0]?.id);
	await again.flush();
	assert.equal(await readFile(file, 'utf8'), compact);
	// 结构损坏：停止写入，原文件不被覆盖。
	await writeFile(file, '{ "version": 1, "annotations": [');
	const broken = createAnnotationStore(file);
	t.after(() => broken.dispose());
	assert.equal(await broken.load(), false);
	assert.throws(() => broken.add(base), (error: unknown) => error instanceof AnnotationFailure && error.key === 'annotations-unavailable');
	await broken.flush();
	assert.equal(await readFile(file, 'utf8'), '{ "version": 1, "annotations": [');
	await writeFile(file, JSON.stringify({ version: 1, annotations: [{ kind: 'highlight', path: 'x.md', original: 'y' }] }));
	const invalid = createAnnotationStore(file);
	t.after(() => invalid.dispose());
	assert.equal(await invalid.load(), false);
	const newerFormat = JSON.stringify({ version: 2, annotations: [{ ...base, thread: ['另一版插件写入的记录'] }] });
	await writeFile(file, newerFormat);
	const unsupported = createAnnotationStore(file);
	t.after(() => unsupported.dispose());
	assert.equal(await unsupported.load(), false);
	assert.throws(() => unsupported.add(base), AnnotationFailure);
	await unsupported.flush();
	assert.equal(await readFile(file, 'utf8'), newerFormat);
	// 有未保存改动的笔记：这段时间里不自动写盘。
	const heldFile = path.join(dir, 'held.json');
	const held = createAnnotationStore(heldFile);
	t.after(() => held.dispose());
	await held.load();
	held.hold('a.md');
	held.add(base);
	await wait(80);
	assert.equal(await readFile(heldFile, 'utf8').then(() => true, () => false), false);
	held.release('a.md');
	await held.flush();
	assert.equal((JSON.parse(await readFile(heldFile, 'utf8')) as { annotations: Annotation[] }).annotations.length, 1);
});

void test('deleting a note’s annotations refuses a stale set and preserves unrelated records after reopening', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotation-delete-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'annotations.json');
	const settings = normalizeSettings({ annotationLocation: 'modal', annotationDisplay: 'table' });
	assert.equal(settings.annotationLocation, 'modal');
	assert.equal(settings.annotationDisplay, 'table');
	assert.equal(normalizeSettings(null).annotationLocation, 'right-sidebar');
	assert.equal(normalizeSettings(null).annotationDisplay, 'gallery');
	const service = createAnnotations({} as App, settings, file);
	t.after(() => service.dispose());
	assert.equal(await service.load(), true);
	const base = { kind: 'comment' as const, path: 'target.md', original: 'part', quote: 'part', plain: 'part', before: '', after: '', from: 0, to: 4, body: 'one' };
	const first = service.create(base);
	const expected = service.recordsOf(base.path);
	service.create({ ...base, kind: 'remark', body: 'two' });
	const other = service.create({ ...base, path: 'other.md' });
	const changes: string[] = [];
	service.subscribe(note => changes.push(note));
	assert.equal(service.removeNote(base.path, expected), false);
	assert.equal(service.recordsOf(base.path).length, 2);
	assert.equal(service.removeNote(base.path, service.recordsOf(base.path)), true);
	assert.equal(service.save(first, 'old card'), false);
	assert.deepEqual(changes, [base.path]);
	await service.flush();
	const reopened = createAnnotationStore(file);
	t.after(() => reopened.dispose());
	assert.equal(await reopened.load(), true);
	assert.deepEqual(reopened.all().map(record => record.id), [other.id]);
});

void test('the service lists located peers, orphan groups, a unique candidate, and moves annotations to the assigned note', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotations-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const files = new Map([['笔记甲.md', '同样的文字在这里。\n'], ['笔记乙.md', '开头。\n\n同样的文字在这里。\n'], ['候选.md', '独一无二的原文\n']]);
	const fake = (path: string) => ({ path, name: path.slice(path.lastIndexOf('/') + 1), extension: 'md' });
	const app = { vault: {
		configDir: 'vault-configuration',
		getFileByPath: (path: string) => files.has(path) ? fake(path) : null,
		cachedRead: async (file: { path: string }) => files.get(file.path)!,
		getMarkdownFiles: () => [...files.keys()].map(fake),
	} } as unknown as App;
	const settings = normalizeSettings(null);
	const service = createAnnotations(app, settings, path.join(dir, 'annotations.json'));
	t.after(() => service.dispose());
	assert.equal(await service.block('笔记甲.md', '同样的文字在这里。\n'), undefined);
	const base = { kind: 'comment' as const, original: '同样的文字', quote: '同样的文字', plain: '同样的文字', before: '', after: '', from: 0, to: 5, body: '内容' };
	const a = service.create({ ...base, path: '笔记甲.md', ...contextOf(files.get('笔记甲.md')!, 0, 5) });
	const b = service.create({ ...base, path: '笔记乙.md', from: 3, to: 8, ...contextOf(files.get('笔记乙.md')!, 3, 8) });
	const lost = service.create({ ...base, path: '笔记乙.md', quote: '已经不在的文字', from: 3, to: 11 });
	assert.deepEqual((await service.peers(a)).map(peer => peer.note), ['笔记乙']);
	assert.deepEqual(await service.peers(b), [{ record: a, note: '笔记甲' }]);
	assert.equal((await service.peers(lost)).length, 0);
	assert.match((await service.block('笔记甲.md', files.get('笔记甲.md')!))!, /"quote":"同样的文字"/u);
	settings.annotations!.sendWithNotes = false;
	assert.equal(await service.block('笔记甲.md', files.get('笔记甲.md')!), undefined);
	settings.annotations!.sendWithNotes = true;
	// 所属笔记找不到：按旧路径分组；大多数原文命中的唯一候选才算找到。
	const orphaned = { ...base, path: '旧目录/方案.md', original: '独一无二的原文', quote: '独一无二的原文', from: 0, to: 7 };
	service.create(orphaned);
	service.create({ ...orphaned, body: '第二条' });
	assert.deepEqual([...service.orphans().keys()], ['旧目录/方案.md']);
	const group = service.orphans().get('旧目录/方案.md')!;
	// 候选带着命中的条数：确认框里要写明「几条里有几条」。
	assert.deepEqual(await service.candidate(group), { path: '候选.md', found: 2 });
	files.set('另一篇.md', '独一无二的原文\n');
	assert.equal(await service.candidate(group), undefined);
	files.delete('另一篇.md');
	// 两条里只命中一条不算大多数；两条都命中才算。
	const draft = { ...base, path: '旧目录/草稿.md', before: '', after: '' };
	const drafts = [
		service.create({ ...draft, original: '甲处原文', quote: '甲处原文', plain: '甲处原文', body: '甲' }),
		service.create({ ...draft, original: '乙处原文', quote: '乙处原文', plain: '乙处原文', body: '乙' }),
	];
	files.set('只有甲.md', '甲处原文\n');
	assert.equal(await service.candidate(drafts), undefined);
	files.set('甲乙.md', '乙处原文在前，甲处原文在后。\n');
	assert.deepEqual(await service.candidate(drafts), { path: '甲乙.md', found: 2 });
	files.delete('甲乙.md');
	files.delete('只有甲.md');
	for (const record of drafts) service.remove(record);
	await service.rename('旧目录', '新目录');
	assert.deepEqual([...service.orphans().keys()], ['新目录/方案.md']);
	await service.rename('新目录', '旧目录');
	service.reassign('旧目录/方案.md', '候选.md');
	assert.deepEqual([service.orphans().size, service.recordsOf('候选.md').length], [0, 2]);
});

function modelsFixture(address = 'https://example.test/v1') {
	const requests: ModelRequest[] = [];
	return { requests, models: {
		modelType: (_provider: string, model: string) => model === 'not-text' ? 'image' : 'text',
		modelConnection: () => ({ api: 'openai-completions', baseUrl: address, source: 'configured' }),
		thinkingOptions: () => ({ levels: ['off', 'medium', 'high'], level: 'medium' }),
		stream(request: ModelRequest) {
			requests.push(request);
			return { async *[Symbol.asyncIterator]() {
				await request.beforeSend?.(address + '/chat/completions');
				yield { type: 'text_delta', delta: '这里是' };
				yield { type: 'text_delta', delta: '生成的批注' };
			}, result: async () => ({ stopReason: 'end', content: '这里是生成的批注' }) as ModelResponse, cancel: () => {} } as unknown as ModelStream;
		},
	} as unknown as ModelService };
}

void test('generating an annotation sends the request, the selection and the note or its section, and stops when the selection changed', async () => {
	const colors = { commentColor: '#086ddd', remarkColor: '#ec7500', sendWithNotes: true };
	const settings: ScribeSettings = normalizeSettings({ providerId: 'test', model: 'chat-text', providerModels: { test: ['chat-text', 'not-text'] },
		annotations: { ...colors, model: { providerId: 'test', model: 'not-text' } } });
	const { requests, models } = modelsFixture();
	// 所选模型不可用（不是文本模型）时拒绝，不换成别的模型。
	assert.throws(() => annotationReceiver(settings, models), (error: unknown) => error instanceof AnnotationFailure && error.key === 'annotations-model-unavailable');
	settings.annotations = { ...colors };
	const receiver = annotationReceiver(settings, models);
	assert.equal(receiver.choice.model, 'chat-text');
	const note = '# 标题\n\n笔记正文。选中的文字在这里。后面还有。\n';
	const from = note.indexOf('选中的文字在这里');
	const chunks: string[] = [];
	let valid = true;
	const generate = () => streamAnnotation({ kind: 'comment', input: '帮我指出论据是否充分', selection: '选中的文字在这里', note, from,
		to: from + '选中的文字在这里'.length, receiver, settings, models, signal: new AbortController().signal, verifySelection: async () => valid, onText: text => { chunks.push(text); } });
	assert.equal(await generate(), '这里是生成的批注');
	assert.deepEqual(chunks, ['这里是', '这里是生成的批注']);
	const [request] = requests;
	assert.ok(request);
	assert.equal(request.usageKind, 'quick-action');
	assert.deepEqual(request.tools, []);
	assert.match(request.system!, /evidence|supported/iu);
	assert.match(request.system!, /Respond in the user's language unless the user explicitly requests another language\./u);
	assert.match(annotationRequest('remark', '要求', '选区', '笔记').system, /background, definitions, or reminders/iu);
	assert.deepEqual(JSON.parse(request.messages[0]!.content), { request: '帮我指出论据是否充分', selection: '选中的文字在这里',
		note: '# 标题\n\n笔记正文。⟦选中的文字在这里⟧。后面还有。\n' });
	assert.equal((JSON.parse(annotationRequest('comment', '草稿', '</request>', '正文').content) as { selection: string }).selection, '</request>');
	valid = false;
	requests.length = 0;
	await assert.rejects(generate(), (error: unknown) => error instanceof AnnotationFailure && error.key === 'annotations-selection-changed');
	assert.equal(requests.length, 0);
	// 笔记超过 8 KB：只发所在的标题小节；没有标题时发所在段落。
	const at = (text: string, quote: string) => text.indexOf(quote);
	const mark = (text: string) => annotationNote(text, '选中的文字', at(text, '选中的文字'), at(text, '选中的文字') + '选中的文字'.length);
	const long = '# 大标题\n\n' + '很长的正文。'.repeat(2000) + '\n\n目标段落里有选中的文字。\n\n## 子标题\n\n其他内容';
	assert.equal(mark(long), '目标段落里有⟦选中的文字⟧。');
	const flat = '很长的正文。'.repeat(2000) + '\n\n目标段落里有选中的文字。\n\n后续段落';
	assert.equal(mark(flat), '目标段落里有⟦选中的文字⟧。');
	const sectioned = '# 标题\n\n' + '很长的正文。'.repeat(2000) + '\n\n## 所在小节\n\n目标段落里有选中的文字。\n\n### 更小\n\n其他内容';
	assert.equal(mark(sectioned), '## 所在小节\n\n目标段落里有⟦选中的文字⟧。\n\n### 更小\n\n其他内容');
	assert.equal(annotationNote('短笔记', '短', 0, 1), '⟦短⟧笔记');
	assert.equal(annotationNote('短笔记', '不在', 0, 2), '短笔记');
});

void test('不同实例同时新增批注，后续单独编辑和删除不会覆盖另一端的改动', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotation-merge-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'annotations.json');
	const [a, b, reopened] = [createAnnotationStore(file), createAnnotationStore(file), createAnnotationStore(file)];
	t.after(() => { a.dispose(); b.dispose(); reopened.dispose(); });
	await Promise.all([a.load(), b.load()]);
	const first = a.add(make({ path: 'a.md', body: 'first' }));
	const second = b.add(make({ path: 'b.md', body: 'second' }));
	await Promise.all([a.flush(), b.flush()]);
	assert.equal(a.recordsOf('a.md')[0], first);
	assert.equal(b.recordsOf('b.md')[0], second);
	first.body = 'updated';
	a.commit();
	await a.flush();
	assert.equal(a.recordsOf('b.md')[0]?.body, 'second');
	b.remove(second);
	await b.flush();
	assert.equal(await reopened.load(), true);
	assert.deepEqual(reopened.all().map(({ body }) => body), ['updated']);
});

void test('同条批注冲突保留两个版本，删除和编辑冲突保留编辑，通知受影响的视图', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotation-conflict-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	for (const mode of ['edit', 'remove-local', 'remove-disk']) {
		const file = path.join(dir, mode + '.json');
		await writeFile(file, JSON.stringify({ version: 1, annotations: [make()] }));
		const open = () => createAnnotations({} as App, normalizeSettings(null), file);
		const a = open(), b = open(), reopened = open();
		t.after(() => { a.dispose(); b.dispose(); reopened.dispose(); });
		await Promise.all([a.load(), b.load()]);
		const warnings: string[] = [], changes: string[] = [];
		b.onStorageIssue(issue => warnings.push(issue));
		const first = a.list()[0]!, second = b.list()[0]!;
		if (mode === 'remove-disk') a.remove(first);
		else a.save(first, '甲');
		if (mode === 'remove-local') b.remove(second);
		else b.save(second, '乙');
		b.subscribe(note => changes.push(note));
		await a.flush();
		await b.flush();
		await reopened.load();
		const kept = reopened.list();
		assert.deepEqual(kept.map(item => item.body).sort(), mode === 'edit' ? ['乙', '甲'] : mode === 'remove-local' ? ['甲'] : ['乙']);
		assert.equal(new Set(kept.map(item => item.id)).size, kept.length);
		assert.deepEqual(warnings, ['annotations-conflict']);
		if (mode !== 'remove-disk') assert.deepEqual(changes, ['note.md']);
	}
});

void test('已加载后文件损坏时拒绝覆盖、提示错误，恢复后仍可重试未保存的改动', async t => {
	const dir = await mkdtemp(path.join(tmpdir(), 'scribe-annotation-retry-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = path.join(dir, 'annotations.json');
	const original = JSON.stringify({ version: 1, annotations: [{ kind: 'remark', path: 'old.md', original: '旧记录' }] });
	await writeFile(file, original);
	const service = createAnnotations({} as App, normalizeSettings(null), file);
	t.after(() => service.dispose());
	assert.equal(await service.load(), true);
	const issues: string[] = [];
	service.onStorageIssue(issue => issues.push(issue));
	const old = service.list()[0]!;
	service.save(old, 'local');
	await writeFile(file, 'broken');
	await assert.rejects(service.flush());
	assert.deepEqual(issues, ['annotations-write-failed']);
	assert.equal(await readFile(file, 'utf8'), 'broken');
	await writeFile(file, original);
	await service.flush();
	const saved = JSON.parse(await readFile(file, 'utf8')) as { annotations: Annotation[] };
	assert.equal(saved.annotations.length, 1);
	assert.equal(saved.annotations[0]?.body, 'local');
	assert.equal(saved.annotations[0]?.id, old.id);
	assert.equal(service.list()[0], old);
});
