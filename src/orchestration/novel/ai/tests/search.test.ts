import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import type { ScribeServices } from '../../../../types';
import type { SearchOptions } from '../../../semantic/sourceIndex';
import type { Evidence } from '../../../semantic/sources';
import type { NovelBook, NovelKind, NovelNote } from '../../model';
import { searchNovel, type NovelRequest } from '..';

const root = '作品/雾港';
function note(id: string, path: string, order: number, kind: NovelKind, fields: Record<string, string>): NovelNote {
	return { id, path: root + '/' + path + '.md', order, kind, version: id + '-v1', fields, links: {} };
}

function setup() {
	const c1 = note('c1', '50_正文/潮来', 1, 'chapter', { name: '潮来', body: '黎明，风铃被潮水卷走。' });
	const c2 = note('c2', '50_正文/潮落', 2, 'chapter', { name: '潮落', body: '这一章的风铃。' });
	const c3 = note('c3', '50_正文/后话', 3, 'chapter', { name: '后话', body: '未来的风铃。' });
	const c4 = note('c4', '50_正文/不参与/前言', 0, 'chapter', { body: '被排除的风铃。' });
	const archive = note('old', '90_存档/前言', 0, 'chapter', { body: '旧稿的风铃。' });
	const p1 = note('p1', '20_角色/风铃', 0, 'person', { name: '风铃', profile: '风铃背后的真相' });
	const s1 = note('s1', '40_场景/风铃', 1, 'scene', { name: '风铃的旅程', events: '跨章的风铃。' });
	s1.links.chapters = ['c2', 'c3'];
	const record = note('m1', '70_工具/75_AI创作/章节记录-' + 'a'.repeat(24), 1, 'memory',
		{ summary: '风铃丢了。', evidence: '风铃被潮水卷走。', knownBy: '风铃', confirmed: 'true', sourceVersion: c1.version });
	record.links.chapters = ['c1'];
	Object.assign(record, { witnesses: [['p1', '风铃']] });
	const book: NovelBook = { id: 'a', root, status: {}, title: '雾港', notes: [c1, c2, c3, c4, archive, p1, s1, record] };
	const request: NovelRequest = { step: 10, mode: 'assist', tool: 'continue', noteId: c2.id };
	const seen: SearchOptions[] = [];
	const state = { verified: true, checks: 0, offline: false, abort: false, revoke: false };
	const controller = new AbortController();
	const hit = (n: NovelNote, text: string): Evidence => ({
		source: 'notes', id: n.path, key: '1', title: '风铃', text, line: 30, hash: 'v1', score: 0.9,
	});
	const index = {
		config: { enabled: true, model: { model: 'test' }, consent: 'ok', exclude: [root + '/50_正文/不参与'] },
		version: 7, target: { local: true, restricted: false, identity: 'test', space: 'v1' }, authorized: true,
		search: async (_: string, options: SearchOptions) => {
			seen.push(options);
			if (state.abort) controller.abort();
			if (state.revoke) index.authorized = false;
			if (state.offline) throw new Error('模拟离线');
			return { hybrid: true, items: [hit(c1, '风铃被潮水卷走。'), hit(c1, '已不存在的句子'), hit(c2, c2.fields.body!), hit(c3, c3.fields.body!),
				hit(c4, c4.fields.body!), hit(p1, p1.fields.profile!), hit(archive, archive.fields.body!), hit(s1, s1.fields.events!),
				{ ...hit(p1, p1.fields.name!), id: '作品/另一部/20_角色/风铃.md' }] };
		},
		verify(items: Evidence[], options: SearchOptions) {
			state.checks++;
			return Promise.resolve(state.verified && items.every(i => options.permissions!.canRetrieveNote!(join(vault, i.id))));
		},
	};
	const vault = '/fiction-test';
	const services = { localSearch: index, paths: { data: join(vault, '.scribe-ai') }, app: { vault: { configDir: '.test-config' } } } as unknown as ScribeServices;
	const search = (q = '风铃') => searchNovel(book, request, q, services, controller.signal);
	return { c1, c2, c3, c4, archive, p1, s1, record, book, request, seen, state, controller, index, vault, search };
}

void test('混合检索预过滤完整路径，按原文核实片段，受限字段只做本地文字匹配', async () => {
	const f = setup();
	const result = await f.search();
	assert.equal(result.kind, 'semantic');
	assert.equal(f.seen.length, 1);
	const options = f.seen[0]!;
	assert.equal(options.folder, root);
	assert.equal(options.permissions!.canRetrieveNote!(join(f.vault, f.c1.path)), true);
	for (const n of [f.c2, f.c3, f.c4, f.archive, f.p1, f.s1, f.record]) {
		assert.equal(options.permissions!.canRetrieveNote!(join(f.vault, n.path)), false);
	}
	assert.equal(options.permissions!.canRetrieveNote!(join(f.vault, '作品/另一部/20_角色/风铃.md')), false);
	assert.equal(options.permissions!.canRead(join(f.vault, f.c1.path)), false);
	assert.equal(options.permissions!.canSendOutbound(), false);
	assert.equal(result.refs[0]!.text, '风铃被潮水卷走。');
	assert.match(result.refs[0]!.label!, /第 30 行/u);
	assert.ok(result.refs.some(r => r.noteId === 's1' && r.field === 'name'));
	assert.ok(result.refs.some(r => r.noteId === 'p1' && r.field === 'name'));
	assert.doesNotMatch(JSON.stringify(result.refs), /跨章的|被排除|这一章|未来|已不存在|旧稿|真相|另一部/u);
	assert.equal(await result.verify(), true);
	assert.equal(f.state.checks, 2);
	f.state.verified = false;
	assert.equal(await result.verify(), false);
});

void test('重载确认严格绑定项目、视点、选入片段、章节顺序、原文版本和目录排除设置', async () => {
	const f = setup();
	const result = await f.search();
	const latest = structuredClone(f.book);
	const selected = { ...f.request, retrieved: [result.refs[0]!] };
	assert.equal(await result.verify(latest, selected), true);
	assert.equal(await result.verify({ ...latest, id: '另一部' }, selected), false);
	assert.equal(await result.verify(latest, { ...selected, pov: 'p1' }), false);
	assert.equal(await result.verify(latest, { ...selected, retrieved: [{ ...selected.retrieved[0]!, text: '潮水' }] }), false);
	for (const override of [{ order: 4 }, { version: 'v2' }, { path: root + '/50_正文/改名.md' }, { readOnly: '过期' }, { fields: { body: '修订' } }]) {
		const changed = { ...latest, notes: latest.notes.map(n => n.id === 'c1' ? { ...n, ...override } : n) };
		assert.equal(await result.verify(changed, selected), false);
	}
	f.index.config.exclude.push(f.c1.path);
	assert.equal(await result.verify(), false);
});

void test('受限视点不检索前章原文，只看角色已知的当前记录，排除重名与证据过期', async () => {
	const f = setup();
	f.request.pov = 'p1';
	const result = await f.search();
	assert.equal(result.kind, 'keyword');
	assert.equal(f.seen.length, 0);
	assert.ok(result.refs.some(r => r.noteId === f.record.id));
	assert.ok(!result.refs.some(r => r.noteId === f.c1.id));
	const other = note('p2', '20_角色/同名角色', 2, 'person', { name: '风铃' });
	f.book.notes.push(other);
	assert.equal(await result.verify(), false);
	assert.ok(!(await f.search()).refs.some(r => r.noteId === f.record.id));
	f.book.notes.pop();
	f.c1.version = '有改动';
	assert.ok(!(await f.search()).refs.some(r => r.noteId === f.record.id));
});

void test('关闭检索、外部嵌入、缺少授权、离线和模型切换均不扩大访问范围', async () => {
	const f = setup();
	f.index.config.enabled = false;
	assert.equal((await f.search()).kind, 'unavailable');
	f.index.config.enabled = true;
	f.index.target.local = false;
	const fallback = await f.search();
	assert.equal(fallback.kind, 'keyword');
	assert.ok(fallback.refs.some(ref => ref.noteId === f.c1.id));
	f.index.target.local = true;
	assert.equal(await fallback.verify(), false);
	f.index.authorized = false;
	assert.equal((await f.search()).kind, 'keyword');
	assert.equal(f.seen.length, 0);
	f.index.authorized = true;
	f.state.offline = true;
	assert.equal((await f.search()).kind, 'keyword');
	f.state.offline = false;
	const semantic = await f.search();
	f.index.target.identity = 'other';
	assert.equal(await semantic.verify(), false);
	f.index.version++;
	assert.equal(f.seen.at(-1)!.allowed?.(), false);
});

void test('查询中撤权或取消不得回退并返回旧稿', async () => {
	const f = setup();
	f.state.revoke = true;
	assert.equal((await f.search()).kind, 'unavailable');
	const second = setup();
	second.state.abort = true;
	await assert.rejects(() => second.search(), { name: 'AbortError' });
});

void test('跳过的场景规划和仅填了姓名的人物笔记都不开放全篇检索', async () => {
	const f = setup();
	f.s1.links.chapters = [f.c2.id];
	f.s1.fields.plan = '风铃的旧规划';
	delete f.p1.fields.profile;
	f.book.status[9] = 'skip';
	const result = await f.search();
	assert.equal(result.kind, 'semantic');
	const permissions = f.seen[0]!.permissions!;
	assert.equal(permissions.canRetrieveNote!(join(f.vault, f.s1.path)), false);
	assert.equal(permissions.canRetrieveNote!(join(f.vault, f.p1.path)), false);
	assert.ok(result.refs.some(ref => ref.noteId === f.s1.id && ref.field === 'events'));
	assert.ok(!result.refs.some(ref => ref.noteId === f.s1.id && ref.field === 'plan'));
});

void test('全书审读可跨章检索，排除整章和切回局部写作后旧结果不可再用', async () => {
	const f = setup();
	f.request.mode = 'review';
	f.request.all = true;
	const result = await f.search();
	const can = (path: string) => f.seen[0]!.permissions!.canRetrieveNote!(path);
	assert.equal(can(join(f.vault, f.c2.path)), true);
	assert.equal(can(join(f.vault, f.c3.path)), true);
	assert.equal(can(join(f.vault, f.c4.path)), false);
	assert.ok(result.refs.some(r => r.noteId === f.c3.id));
	assert.equal(await result.verify(f.book, { ...f.request, all: false }), false);
	assert.equal(await result.verify(f.book, { ...f.request, mode: 'assist', all: false }), false);
	f.request.exclude = [f.c3.id];
	assert.equal(await result.verify(), false);
	const revised = await f.search();
	assert.equal(f.seen.at(-1)!.permissions!.canRetrieveNote!(join(f.vault, f.c3.path)), false);
	assert.ok(!revised.refs.some(r => r.noteId === f.c3.id || r.noteId === f.s1.id));
});
