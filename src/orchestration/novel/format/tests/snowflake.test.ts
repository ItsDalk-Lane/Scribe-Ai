import assert from 'node:assert/strict';
import test from 'node:test';
import { parse } from 'yaml';
import type { NovelKind, NovelNote } from '../../model';
import {
	createNovelNote, createNovelProject, isNovelMetadata, isNovelPath, novelMetadataPath, novelNotePath,
	parseNovelBook, patchNovelNote, patchNovelProgress,
} from '..';
import { marked, readMarkdown, scanSections } from '../markdown';

const root = '长篇/时钟';
const meta = novelMetadataPath(root);
function example() {
	const plan = createNovelProject(root, '时钟', 'book-1');
	const book = () => parseNovelBook(root, plan.files);
	function get(kind: NovelKind) {
		const note = book().notes.find(n => n.kind === kind);
		assert.ok(note);
		return note;
	}
	function add(kind: NovelKind, id: string, name: string, attrs: Record<string, string> = {}, links: NovelNote['links'] = {}) {
		const path = novelNotePath(book(), kind, name, attrs.kind);
		plan.files.set(path, createNovelNote(book(), {id, path, version: '', kind, order: 1024, fields: {name, ...attrs}, links}));
		return path;
	}
	return {...plan, book, get, add};
}

void test('中文项目起始目录、模板、类型、词条和正文入口一致，系统模板不作为实体加载', () => {
	const {files, folders, book, get} = example();
	assert.equal(files.size, 32);
	assert.equal([...files.keys()].filter(p => p.includes('_模板_')).length, 10);
	assert.equal(new Set(folders).size, folders.length);
	assert.ok(folders.includes(root + '/60_世界观/62_地点/623_关系'));
	assert.ok(files.has(root + '/20_角色/21_类别/配角/配角.md'));
	assert.ok(isNovelMetadata(meta));
	assert.equal([...files.keys()].filter(p => isNovelPath(root, p)).length, 6);
	assert.ok(!isNovelPath(root, root + '/50_正文/../00_系统/051_模板_初稿.md'));
	assert.ok(!isNovelPath(root, root + '/70_工具/75_AI创作/作者指导.md'));
	for (const [path, source] of files) {
		assert.ok(folders.includes(path.slice(0, path.lastIndexOf('/'))));
		if (path.endsWith('.base')) {
			const base = parse(source) as {filters: {and: string[]}};
			assert.ok(base.filters.and.includes('note["snowflake-project-id"] == "book-1"'));
		} else {
			const raw = readMarkdown(source);
			assert.equal(raw.values['snowflake-schema'], 3);
			assert.equal(raw.values['snowflake-project-id'], 'book-1');
			assert.equal(scanSections(raw.body).error, '');
		}
	}
	assert.equal(book().title, '时钟');
	assert.equal(get('chapter').fields.body, '');
	assert.equal(book().notes.some(n => n.readOnly), false);
	assert.throws(() => createNovelProject('.private/隐藏', '新书', 'id'));
	assert.throws(() => createNovelProject(root, '标题\n---', 'id'));
});

void test('角色、世界观、场景与跨卷章节通过稳定编号和显式双链往返，禁止从同名文本推断', () => {
	const {book, files, get, add} = example();
	const person = add('person', 'p', '林舟', {role: '主角', motive: '求证', brief: '修钟人', outline: '登塔', profile: '寡言'});
	add('world', 'w', '钟楼', {kind: '地点', desc: '旧塔', notes: '铜钟'});
	const chapter = get('chapter');
	const path = add('scene', 's', '相遇', {cast: '林舟', plan: '下雨'}, {pov: ['p'], place: ['w'], chapters: [chapter.id]});
	assert.equal(get('scene').links.cast, undefined);
	assert.equal(get('scene').fields.place, '钟楼');
	assert.deepEqual(get('scene').links, {pov: ['p'], place: ['w'], chapters: [chapter.id]});
	assert.deepEqual(get('world').fields, {name: '钟楼', kind: '地点', desc: '旧塔', notes: '铜钟'});
	assert.ok(files.get(person)?.includes('[[长篇/时钟/20_角色/21_类别/主角/主角|主角]]'));
	files.set(path, patchNovelNote(book(), get('scene'), files.get(path)!, {links: {cast: ['p'], place: []}, order: 640}));
	assert.deepEqual(get('scene').links.cast, ['p']);
	assert.equal(get('scene').fields.place, '');
	assert.equal(get('scene').order, 640);
	assert.equal(get('scene').fields.plan, '下雨');
	assert.throws(() => patchNovelNote(book(), get('scene'), files.get(path)!, {links: {place: ['p']}}));
	assert.throws(() => patchNovelNote(book(), get('scene'), files.get(path)!, {links: {cast: ['missing']}}));
});

void test('属性、区段和标题局部修改保留 BOM、混合注释、换行与自定义字段', () => {
	const {book, files, get, add} = example();
	const p = add('person', 'p1', '林舟', {outline: '旧稿', brief: '故事'});
	const suffix = '\n\n## 手写资料\n' + marked('custom-fields', '身高 180') + '\n';
	const old = '\uFEFF' + (files.get(p)!.replace('snowflake-goal: ""', '标签: [a,b] # 保留\nsnowflake-goal: "" # 手写')
		+ suffix).replaceAll('\n', '\r\n');
	files.set(p, old);
	const patched = patchNovelNote(book(), get('person'), old, {fields: {name: '沈青', goal: '雪夜：见面', outline: '新稿\n两段'}});
	files.set(p, patched);
	assert.ok(patched.startsWith('\uFEFF---\r\n'));
	assert.ok(patched.includes('标签: [a,b] # 保留\r\nsnowflake-goal: "雪夜：见面" # 手写'));
	assert.ok(patched.includes('# 沈青\r\n'));
	assert.ok(!patched.replaceAll('\r\n', '').includes('\n'));
	assert.ok(patched.endsWith(suffix.replaceAll('\n', '\r\n')));
	assert.equal(get('person').fields.outline, '新稿\n两段');
	assert.equal(get('person').fields.brief, '故事');
	assert.throws(() => patchNovelNote(book(), get('person'), old, {fields: {outline: '旧稿'}}));
	assert.throws(() => patchNovelNote(book(), get('person'), patched, {fields: {plan: '跨字段'}}));
});

void test('嵌套、重复、断裂与错序标记阻断，禁止从候选注入控制标记', () => {
	const {files, book, get} = example();
	const path = get('plot').path;
	const raw = files.get(path)!;
	const token = '<!-- snowflake:section:plot-synopsis:end -->';
	for (const replacement of ['', token + '\n' + token, marked('custom-fields') + '\n' + token, token.replace('end', 'start')]) {
		const edited = raw.replace(token, replacement);
		files.set(path, edited);
		assert.ok(get('plot').readOnly);
		assert.throws(() => patchNovelNote(book(), get('plot'), edited, {fields: {plot: '改'}}));
	}
	files.set(path, raw);
	assert.throws(() => patchNovelNote(book(), get('plot'), raw, {fields: {plot: marked('custom-fields')}}));
	const future = raw.replace('snowflake-schema: 3', 'snowflake-schema: 4');
	files.set(path, future);
	assert.ok(get('plot').readOnly);
	files.set(meta, files.get(meta)!.replace('snowflake-schema: 3', 'snowflake-schema: 4'));
	assert.ok(book().readOnly);
	assert.throws(() => patchNovelProgress(files.get(meta)!, {1: 'done'}));
});

void test('无身份的原版章节在显式修改时补身份，移动后原样保留自定义正文', () => {
	const {files, book, get} = example();
	const first = get('chapter');
	const raw = '---\n{"snowflake-schema":3,"snowflake-document":"draft","snowflake-project-id":"book-1"}\n---\n# 手写题记\n\n正文';
	files.set(first.path, raw);
	const chapter = get('chapter');
	assert.ok(chapter.id);
	assert.equal(chapter.fields.body, '# 手写题记\n\n正文');
	const patched = patchNovelNote(book(), chapter, raw, {fields: {name: '新章'}, order: 2048});
	assert.ok(patched.endsWith('# 手写题记\n\n正文'));
	files.delete(first.path);
	files.set(root + '/50_正文/第一卷/新章.md', patched);
	const moved = get('chapter');
	assert.equal(moved.id, chapter.id);
	assert.equal(moved.fields.name, '新章');
	assert.equal(moved.order, 2048);
	const changed = patchNovelProgress(files.get(meta)!, {...book().status, 1: 'done', 9: 'skip'}, moved);
	files.set(meta, changed);
	assert.equal(book().status[9], 'skip');
	assert.ok(changed.includes('[[长篇/时钟/50_正文/第一卷/新章|新章]]'));
	assert.throws(() => patchNovelProgress(changed, {10: 'review'}));
});

void test('原型阅读副本识别与切换世界观备注，保留相对双链', () => {
	const {files, book, get, add} = example();
	add('person', 'p1', '林舟');
	const location = add('world', 'w1', '旧楼', {kind: '地点', notes: '灯坏了'});
	add('scene', 's1', '停钟', {}, {cast: ['p1'], place: ['w1']});
	for (const [path, raw] of files) {
		files.set(path, raw.replace('snowflake-schema: 3\n', path === meta ? 'prototype-export: true\n' : '')
			.replace('snowflake-worldbuilding-kind: "location"', '种类: 地点').replace('snowflake-description: ""\n', '')
			.replaceAll('[[' + root + '/', '[['));
	}
	assert.equal(book().readOnly, undefined);
	assert.equal(get('world').fields.desc, '灯坏了');
	assert.deepEqual(get('scene').links.cast, ['p1']);
	files.set(location, patchNovelNote(book(), get('world'), files.get(location)!, {fields: {notes: '需要维修'}}));
	assert.equal(get('world').fields.desc, '灯坏了');
	assert.equal(get('world').fields.notes, '需要维修');
});

void test('拆章产生的开头与结尾换行在新建和更新正文时原样保留', () => {
	for (const body of ['', '\n', '\n\n', '\n正文\n', '\n正文\n\n', '结尾', '\n\n新章第一行']) {
		const {files, book, add} = example();
		const path = add('chapter', 'chapter-split', '下半章', {body});
		const chapter = book().notes.find(n => n.path === path)!;
		assert.equal(chapter.fields.body, body);
		const updated = '\n\n首行\n' + body;
		files.set(path, patchNovelNote(book(), chapter, files.get(path)!, {fields: {body: updated}}));
		assert.equal(book().notes.find(n => n.path === path)!.fields.body, updated);
	}
});

void test('增量解析按当前文件重建链接，外部改名、同名、删除、恢复时与全新打开一致', () => {
	const {book, files, add} = example();
	const person = add('person', 'p', '林舟');
	const scene = add('scene', 's', '相遇', {}, {cast: ['p']});
	files.set(scene, files.get(scene)!.replaceAll('[[长篇/时钟/20_角色/林舟|林舟]]', '[[林舟]]'));
	const previous = {book: book(), files: new Map(files)};
	const original = previous.book.notes.find(n => n.id === 's')!;
	const current = () => {
		const next = parseNovelBook(root, files, previous);
		assert.deepEqual(next, book());
		assert.equal(original.fields.cast, '林舟');
		assert.deepEqual(original.links.cast, ['p']);
		return next.notes.find(n => n.id === 's')!;
	};
	const changed = files.get(person)!.replace('snowflake-character-name: "林舟"', 'snowflake-character-name: "新名"');
	files.set(person, changed);
	assert.equal(current().fields.cast, '新名');
	const duplicate = root + '/20_角色/同名/林舟.md';
	files.set(duplicate, changed.replace('snowflake-character-id: "p"', 'snowflake-character-id: "q"'));
	assert.equal(current().links.cast, undefined);
	files.delete(person);
	assert.deepEqual(current().links.cast, ['q']);
	files.delete(duplicate);
	assert.equal(current().links.cast, undefined);
	files.set(person, changed);
	assert.deepEqual(current().links.cast, ['p']);
});

void test('人物改名保留同一属性内的自由文字和未登记链接，手写替换可以主动解除旧关联', () => {
	const {book, files, get, add} = example();
	const person = add('person', 'p', '林舟');
	const scene = add('scene', 's', '相遇', {}, {cast: ['p']});
	const raw = files.get(scene)!.replace(/^(snowflake-scene-characters: \[.*)\]$/mu,
		'$1,"未登记","[[项目外/陌生人|神秘人]]"]');
	files.set(scene, raw);
	const previousBook = book();
	assert.equal(get('scene').fields.cast, '林舟、未登记、神秘人');
	files.set(person, patchNovelNote(previousBook, get('person'), files.get(person)!, {fields: {name: '沈青'}}));
	const patched = patchNovelNote(book(), get('scene'), raw, {links: {cast: ['p']}, previousBook});
	files.set(scene, patched);
	assert.ok(patched.includes('[[项目外/陌生人|神秘人]]'));
	assert.equal(get('scene').fields.cast, '沈青、未登记、神秘人');
	assert.deepEqual(get('scene').links.cast, ['p']);
	const next = book();
	files.set(scene, patchNovelNote(next, get('scene'), patched, {
		links: {cast: []}, fields: {cast: '沈青、林舟'}, previousBook: next,
	}));
	assert.equal(get('scene').fields.cast, '沈青、林舟');
	assert.equal(get('scene').links.cast, undefined);
});

void test('手写章节缺少顺序号时自然排序，章名后无空行也能保留正文开头的换行', () => {
	const {book, files, add} = example();
	const tenth = add('chapter', 'c10', '第10章', {body: '甲'});
	const second = add('chapter', 'c2', '第2章', {body: '乙'});
	for (const path of [tenth, second]) {
		files.set(path, files.get(path)!.replace('snowflake-manuscript-sequence: 1024\n', '').replace('章\n\n', '章\n'));
	}
	const chapters = book().notes.filter(n => n.kind === 'chapter').sort((a, b) => a.order - b.order);
	assert.deepEqual(chapters.map(n => n.fields.name), ['初稿', '第2章', '第10章']);
	files.set(second, patchNovelNote(book(), chapters[1]!, files.get(second)!, {fields: {body: '\n新内容'}}));
	assert.equal(book().notes.find(n => n.path === second)?.fields.body, '\n新内容');
});
