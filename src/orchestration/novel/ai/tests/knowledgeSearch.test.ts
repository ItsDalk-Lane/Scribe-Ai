import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import type { ScribeServices } from '../../../../types';
import type { KnowledgeSearchOptions, KnowledgeSearchResult } from '../../../knowledge';
import type { NovelBook, NovelKind, NovelNote } from '../../model';
import type { NovelRequest } from '..';
import { searchNovel } from '..';
import { bookIndexScope } from '../search';

const root = '作品/雾港';
function note(id: string, path: string, order: number, kind: NovelKind, fields: Record<string, string>): NovelNote {
	return { id, path: root + '/' + path + '.md', order, kind, version: id + '-v1', fields, links: {} };
}

function setup() {
	const c1 = note('c1', '50_正文/潮来', 1, 'chapter', { name: '潮来', body: '黎明，风铃被潮水卷走。' });
	const c2 = note('c2', '50_正文/潮落', 2, 'chapter', { name: '潮落', body: '夜里的风铃。' });
	const c3 = note('c3', '50_正文/后话', 3, 'chapter', { name: '后话', body: '未来的风铃。' });
	const excluded = note('c4', '50_正文/不参与/前言', 0, 'chapter', { body: '被排除的风铃。' });
	const p1 = note('p1', '20_角色/风铃', 0, 'person', { name: '风铃', profile: '风铃背后的真相' });
	const book: NovelBook = { id: 'a', root, status: {}, title: '雾港', notes: [c1, c2, c3, excluded, p1] };
	const request: NovelRequest = { step: 10, mode: 'assist', tool: 'continue', noteId: c2.id };
	const vault = '/fiction-test';
	const state = {
		enabled: true,
		authorization: 'valid',
		scope: { kind: 'vault' } as { kind: 'vault' } | { kind: 'directory'; path: string },
		excludeDirectories: [] as string[],
		categories: { markdown: true, text: true, pdf: true, docx: true, xlsx: true },
		embeddingAvailable: true,
		restricted: false,
		local: true,
		signature: 'sig-1',
		receiptVerified: true,
		calls: [] as KnowledgeSearchOptions[],
		receiptAllowed: [] as string[][],
		result: {
			status: 'ok', mode: 'fast', durationMs: 1, stages: [], degraded: [], generation: 1,
			indexing: { pending: 0, building: false },
			receipt: { version: 1, at: 1, mode: 'fast', query: '风铃', generation: 1, items: [] },
			hits: [{
				documentPath: c1.path, documentTitle: '潮来', documentKind: 'markdown',
				chunkIndex: 0, contentHash: 'h1', documentVersion: c1.version, documentContentFingerprint: 'f',
				locator: { path: c1.path, lineStart: 3, lineEnd: 3 }, headingPath: [],
				text: '风铃被潮水卷走。', score: 0.9, scores: { vector: 0.9 },
				knowledgePoints: [], entities: [], matchSources: ['chunk-vector'],
			}],
		} as unknown as KnowledgeSearchResult,
	};
	const services = {
		knowledge: {
			snapshot: () => ({
				availability: 'ready',
				status: {
					enabled: state.enabled,
					authorization: state.authorization,
					scope: {
						scope: state.scope,
						excludeDirectories: state.excludeDirectories,
						excludeFiles: [],
						categories: state.categories,
					},
				},
			}),
			describeReceivers: () => [
				{ role: 'embedding', providerId: 'test', model: 'embed', available: state.embeddingAvailable, address: 'https://embed.test/v1', local: state.local, restricted: state.restricted },
			],
			retrievalSignature: () => [state.signature, state.enabled, state.authorization, state.scope.kind,
				state.scope.kind === 'directory' ? state.scope.path : '', state.excludeDirectories.join(','),
				state.categories.markdown, state.local, state.embeddingAvailable].join('|'),
			search: async (options: KnowledgeSearchOptions) => {
				state.calls.push(options);
				return state.result;
			},
			readReceipt: (_receipt: unknown, options: { access?: { allowedPaths?: readonly string[] } } = {}) => {
				state.receiptAllowed.push([...(options.access?.allowedPaths ?? [])]);
				return {
					status: 'ok', durationMs: 1,
					items: [{
						documentPath: c1.path, chunkIndex: 0, contentHash: 'h1', documentVersion: c1.version,
						state: state.receiptVerified ? 'verified' : 'changed',
					}],
				};
			},
		},
		localSearch: undefined,
		paths: { data: join(vault, '.scribe-ai') },
		app: { vault: { configDir: '.test-config' } },
	} as unknown as ScribeServices;
	const controller = new AbortController();
	const search = (q = '风铃') => searchNovel(book, request, q, services, controller.signal);
	return { c1, c2, c3, excluded, p1, book, request, services, state, controller, vault, search };
}

void test('小说工作台按知识库范围判定状态，记忆目录、排除目录与类别开关都生效', () => {
	const f = setup();
	const check = (path = root) => bookIndexScope(path, f.services);
	assert.equal(check(), 'indexLocal');
	assert.equal(check('Scribe 记忆/某书'), 'indexExcluded');
	assert.equal(check('.test-config/某书'), 'indexExcluded');
	f.state.scope = { kind: 'directory', path: root };
	f.state.excludeDirectories = ['作品'];
	assert.equal(check(), 'indexExcluded');
	f.state.scope = { kind: 'directory', path: root };
	f.state.excludeDirectories = [];
	assert.equal(check(), 'indexLocal');
	f.state.categories.markdown = false;
	assert.equal(check(), 'indexExcluded');
	f.state.categories.markdown = true;
	f.state.enabled = false;
	assert.equal(check(), 'indexOff');
	f.state.enabled = true;
	f.state.authorization = 'missing';
	assert.equal(check(), 'indexPaused');
	f.state.authorization = 'valid';
	f.state.embeddingAvailable = false;
	assert.equal(check(), 'indexPaused');
	f.state.embeddingAvailable = true;
	f.state.local = false;
	assert.equal(check(), 'indexExternal');
});

void test('只传本书完整可见笔记给本机快速检索，按原文核实并可重新校验回执', async () => {
	const f = setup();
	f.state.excludeDirectories = [root + '/50_正文/不参与'];
	const result = await f.search();
	assert.equal(result.kind, 'semantic');
	assert.equal(f.state.calls.length, 1);
	const options = f.state.calls[0]!;
	assert.equal(options.mode, 'fast');
	assert.equal(options.limit, 8);
	assert.deepEqual(options.access?.allowedPaths, [f.c1.path]);
	assert.deepEqual(f.state.receiptAllowed, [[f.c1.path]]);
	assert.ok(result.refs.some((ref) => ref.noteId === f.c1.id && ref.field === 'body'));
	// 宿主没有原文可核对时省略行号，不把分块起始行当成摘录行。
	assert.doesNotMatch(result.refs[0]!.label ?? '', /第 \d+ 行/u);
	assert.ok(!result.refs.some((ref) => ref.noteId === f.c2.id || ref.noteId === f.c3.id));
	assert.ok(result.refs.every((ref) => ref.noteId !== f.p1.id || ref.field === 'name'));
	assert.ok(result.refs.some((ref) => ref.noteId === f.c1.id && ref.field === 'body'));
	assert.equal(await result.verify(), true);
	f.state.signature = 'sig-2';
	assert.equal(await result.verify(), false);
	f.state.receiptVerified = false;
	f.state.signature = 'sig-1';
	assert.equal(await result.verify(), false);
});

void test('纯关键词命中不冒充语义引用，仍按原文与笔记版本核验', async () => {
	const f = setup();
	const hit = f.state.result.hits[0]!;
	hit.matchSources = ['keyword'];
	hit.scores = { lexical: 0.5 };
	const result = await f.search('风铃');
	assert.equal(result.kind, 'keyword');
	assert.ok(result.refs.some((ref) => ref.noteId === f.c1.id && ref.field === 'body'));
	assert.equal(f.state.receiptAllowed.length, 0);
	assert.equal(await result.verify(), true);
});

void test('外部嵌入或未授权时只做本书原文回退，不调用知识库检索也不出网', async () => {
	for (const configure of [
		() => { const f = setup(); f.state.local = false; return f; },
		() => { const f = setup(); f.state.authorization = 'missing'; return f; },
		() => { const f = setup(); f.state.embeddingAvailable = false; return f; },
	]) {
		const f = configure();
		f.state.excludeDirectories = [root + '/50_正文/不参与'];
		const result = await f.search('风铃');
		assert.equal(result.kind, 'keyword');
		assert.equal(f.state.calls.length, 0);
		assert.ok(result.refs.some((ref) => ref.noteId === f.c1.id));
		assert.ok(!result.refs.some((ref) => ref.noteId === f.excluded.id || ref.noteId === f.c3.id));
		assert.equal(await result.verify(), true);
	}
	const off = setup();
	off.state.enabled = false;
	assert.equal((await off.search()).kind, 'unavailable');
	assert.equal(off.state.calls.length, 0);
});