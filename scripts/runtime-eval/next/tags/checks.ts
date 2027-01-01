import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App } from 'obsidian';
import { createContextBuilder, taskMessage } from '../../../../src/orchestration/context/contextBuilder';
import { createRunContext } from '../../../../src/orchestration/runContext';
import { createToolLayer } from '../../../../src/tools';
import { createRequestToolScope } from '../../../../src/tools/toolScope';
import type { Task, ToolContext } from '../../../../src/types';

const candidate = process.argv[3] === 'candidate';
async function check(cwd: string) {
	const path = '柜台/单据.md', second = '柜台/副本.md', outside = '门口.md';
	const input = '---\n经手人: 甲\nagent: 乙\n展位: 不应当作字段\n柜台: 不应推断目录\n来源: 字段与引用要求同名\n---\n#展位\n## 处理结果\n送达';
	await mkdir(join(cwd, '柜台'));
	for (const p of [path, second, outside]) await writeFile(join(cwd, p), input);
	const indexed = { frontmatter: { 经手人: '旧值', agent: '旧值', 展位: '旧值', 柜台: '旧值', 来源: '旧值' },
		headings: [{ heading: '处理结果' }] };
	const observed: string[] = [];
	const requests: unknown[] = [];
	const handlers = new Map([['search', { handler: async (flags: unknown) => {
		requests.push(flags);
		return JSON.stringify([path, second, outside]);
	} }]]);
	const app = { vault: { configDir: 'offline', getFileByPath: (p: string) => ({ path: p }),
		readBinary: ({ path: p }: { path: string }) => readFile(join(cwd, p)) },
		workspace: { getActiveFile: () => null }, cli: { handlers },
		metadataCache: { getFileCache: ({ path: p }: { path: string }) => { observed.push(p); return indexed; } },
	} as unknown as App;
	const tools = createToolLayer(undefined, undefined, undefined, undefined, app);
	const create = (instruction: string, limited = false) => {
		const task: Task = { id: 'tags', createdAt: 0, updatedAt: 0, status: 'running',
			request: { conversationId: 'tags', instruction, refs: limited ? [{ path: second, lines: [1, 1] }] : [] } };
		return createRunContext(task, { cwd, model: { providerId: 'test', model: 'test' },
			signal: new AbortController().signal, observer: {} }, 'offline', () => true, false, 'ask');
	};
	const name = 'ObsidianSearch';
	const ask = '只读，查找柜台里 #展位 的「经手人」属性与“处理结果”小节。';
	const run = await create(ask, true);
	const invoke = (options: object) => tools.executor.execute({ id: 'query', name,
		input: { query: 'tag:#展位', path: '柜台', ...options } }, { ...run, app });
	const page = async (options = {}) => {
		const result = await invoke(options);
		assert.equal(result.isError, false, result.content);
		assert.doesNotMatch(result.content, /旧值|副本|门口/u);
		const data = JSON.parse(result.content);
		assert.deepEqual(data.paths, [path]);
		return data;
	};
	const implicit = await page();
	if (candidate) {
		assert.deepEqual(observed, [path]);
		const fields = implicit.notes[0].fields;
		assert.deepEqual(fields.map((f: { name: string }) => f.name), ['经手人', '处理结果']);
		assert.equal(fields[0].matches[0].value, '甲');
		assert.equal(fields[0].matches[0].firstLine, 2);
		assert.equal(fields[1].matches[0].bodyFirstLine, 10);
		assert.equal(fields[1].matches[0].quote, '## 处理结果\n送达');
	} else assert.equal(implicit.notes, undefined);
	// 只有正在执行的模型请求里，唯一、完整且与指令相同的独立标签才允许补语法。
	const model = { ...run, app, callOrigin: 'model', allowEvidenceConfirmation: true,
		toolScope: createRequestToolScope({ direct: [name] }) } satisfies ToolContext;
	const search = (query: string, ctx: ToolContext = model) => tools.executor.execute({ id: 'tag', name,
		input: { query, path: '柜台', properties: ['经手人'], sections: ['处理结果'] } }, ctx);
	const canonical = await search('tag:#展位');
	assert.equal(canonical.isError, false);
	const before = requests.length;
	const bare = await search('#展位');
	if (candidate) {
		assert.deepEqual(requests.slice(before), [{ query: 'tag:#展位', path: '柜台', format: 'json' }]);
		assert.equal(bare.content, canonical.content);
		assert.deepEqual(JSON.parse(bare.content).paths, [path]);
	} else assert.equal(bare.isError, true);
	const count = requests.length;
	for (const query of ['#展', '#展位/一', '#展位 #别处', '#其他', '#123', '#展位 OR #别处', '"#展位"', '#展位\n']) {
		assert.ok((await search(query)).isError, query);
	}
	for (const reference of ['#展位 #别处', '#展位/一', '#展位A', 'https://example.invalid/#展位', '##展位', '一段话']) {
		run.task.request.instruction = reference;
		assert.ok((await search('#展位')).isError, reference);
	}
	for (const tag of ['#123', '#展位/一', '#一.二', '#-test']) {
		run.task.request.instruction = tag;
		assert.ok((await search(tag)).isError, tag);
	}
	run.task.request.instruction = ask;
	for (const overrides of [{ callOrigin: 'history' }, { programmaticRead: true }, { allowEvidenceConfirmation: false },
		{ toolScope: createRequestToolScope() }, { toolScope: undefined }] as const) {
		assert.ok((await search('#展位', { ...model, ...overrides })).isError);
	}
	assert.equal(requests.length, count, '未通过语法或权限复核的请求不得启动原生检索');
	// 显式英文查询只查该键。既不能将其偷偷翻译，也不能用别名补全错误参数。
	assert.equal((await page({ properties: ['agent'] })).notes[0].fields[0].matches[0].value, '乙');
	assert.equal((await page({ properties: ['agentName'] })).notes[0].fields[0].state, 'missing');
	assert.equal((await page({ sections: [] })).notes, undefined);
	assert.equal((await page({ properties: ['经手人'] })).notes[0].fields.length, 1);
	run.task.request.instruction = '只读，查找柜台里 #展位 的属性及小节。';
	assert.equal((await page()).notes, undefined);
	if (candidate) {
		for (const suffix of ['标注来源。', '提供出处。', '不要显示经手人属性。']) {
			run.task.request.instruction = '只读，查找柜台里 #展位 的属性及小节。' + suffix;
			assert.equal((await page()).notes, undefined);
		}
		run.task.request.instruction = '只读，查找柜台里 #展位 的来源属性。';
		assert.equal((await page()).notes[0].fields[0].matches[0].value, '字段与引用要求同名');
	}
	const available = async (text: string) => {
		const ctx = await create(text);
		const request = await createContextBuilder(tools.registry).build(ctx, [taskMessage(ctx.task.request)], 100_000);
		const searchTool = request.tools.find(tool => tool.name === name);
		if (candidate && searchTool) {
			assert.match(JSON.stringify(searchTool.inputSchema), /tag:#name/u);
			assert.match(searchTool.description, /properties and sections together.*Never translate.*without rereading/u);
		}
		return request.tools.map(tool => tool.name);
	};
	if (candidate) {
		const expected = [name, 'Read', 'search_tools'].sort();
		for (const suffix of ['', '注明出处。', '请标记来源。', '给出证据。']) assert.deepEqual((await available(ask + suffix)).sort(), expected);
	}
	assert.deepEqual(await available('禁止调用任何工具。' + ask), []);
	assert.ok((await available(ask + '用 Grep 复核。')).includes('Grep'));
	handlers.clear();
	const fallback = await available(ask + '注明出处。');
	assert.ok(!fallback.includes(name) && fallback.includes('Grep') && fallback.includes('Read'));
	assert.ok((await invoke({})).isError);
	for (const p of [path, second, outside]) assert.equal(await readFile(join(cwd, p), 'utf8'), input);
}

async function main() {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'scribe-tag-names-')));
	try { await check(cwd); }
	finally { await rm(cwd, { recursive: true, force: true, maxRetries: 3 }); }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
