import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createContextBuilder, taskMessage } from '../../orchestration/context/contextBuilder';
import { createRunContext } from '../../orchestration/runContext';
import { createReadDelivery } from '../../runtime/readDelivery';
import type { Task, ToolContext, ToolDefinition } from '../../types';
import { createToolLayer } from '..';
import { obsidianSearchToolName } from '../workspaceTools';
import { hasMacShellSandbox } from '../external/macosShellSandbox';

void test('QuickJS 并发读取仍按请求顺序逐项交付，并只引用实际读取过的行', async (t) => {
	const { app, cwd, layer, createRun } = await fixture(t);
	await writeFile(join(cwd, 'Plan/A.md'), 'A 的原文');
	await writeFile(join(cwd, 'Plan2/C.md'), 'C 的原文');
	const run = await createRun();
	let active = 0, peak = 0;
	const invoke = (code: string, concurrency: number) => layer.executor.execute({ id: 'program', name: 'run_code', input: { code } },
		{ ...run, app, programmaticConcurrency: concurrency, async recordAudit(event) {
			if (event.kind !== 'tool' || event.tool !== 'Read') return;
			if (event.phase === 'start') {
				peak = Math.max(peak, ++active);
				await new Promise<void>(resolve => setImmediate(resolve));
			} else active--;
		} });
	const program = `const rows = await tools.ReadMany(['Plan/A.md','Plan2/C.md','missing.md']);\nreturn {result: rows.map(row => row.ok), citations: rows.filter(row => row.ok).map(row => ({source:row.source,line:1}))};`;
	const parallel = await invoke(program, 2);
	assert.equal(peak, 2);
	peak = 0;
	const serial = await invoke(program, 1);
	assert.equal(peak, 1);
	assert.equal(parallel.isError, false, parallel.content);
	const { concurrentReads, evidence, ...parallelOutput } = JSON.parse(parallel.content) as {
		evidence?: string;
		concurrentReads?: {peak: number; dispatched: number}; citations: {path: string; line: number; quote: string}[];
	};
	assert.deepEqual(concurrentReads, { peak: 2, dispatched: 2 });
	assert.equal(evidence, 'PTC-1');
	assert.deepEqual(JSON.parse(serial.content), { ...parallelOutput, evidence: 'PTC-2', reusedReads: 2 });
	const verify = (ctx = run) => layer.executor.execute({ id: 'verify', name: 'run_code', input: {
		verify: evidence, code: 'throw new Error("复核回执时不执行脚本");',
	} }, { ...ctx, app });
	const unchanged = JSON.parse((await verify()).content) as { verified?: boolean; count?: number; citations?: unknown };
	assert.deepEqual([unchanged.verified, unchanged.count, unchanged.citations], [true, 2, undefined]);
	assert.deepEqual(parallelOutput.citations.map(({ quote }) => quote), ['A 的原文', 'C 的原文']);
	assert.equal((await invoke('return {result:1,citations:[{source:1,line:1}]}', 2)).isError, true);
	const quote = `const row = await tools.Read({file_path:'./Plan/A.md',offset:1,limit:1});
		return {result:row.ok,citations:[{path:row.path,line:1}]};`;
	assert.deepEqual(JSON.parse((await invoke(quote, 1)).content), { result: true, toolCalls: 1, evidence: 'PTC-3',
		reusedReads: 1, citations: [{ path: 'Plan/A.md', line: 1, quote: 'A 的原文' }] });
	await writeFile(join(cwd, 'Plan/A.md'), '# 新版封面\nA 的新版正文');
	const changed = JSON.parse((await verify()).content) as { verified?: boolean; reread?: string[] };
	assert.deepEqual([changed.verified, changed.reread], [false, ['Plan/A.md']]);
	const revised = await invoke(quote.replace('offset:1', 'offset:2').replace('line:1', 'line:2'), 1);
	assert.deepEqual(JSON.parse(revised.content), { result: true, toolCalls: 1, evidence: 'PTC-4',
		citations: [{ path: 'Plan/A.md', line: 2, quote: 'A 的新版正文' }] });
	const anotherRun = await createRun();
	assert.equal((await verify(anotherRun)).isError, true);
	const fresh = await layer.executor.execute({ id: 'new-run', name: 'run_code', input: { code: quote } }, { ...anotherRun, app });
	assert.deepEqual(JSON.parse(fresh.content), { result: true, toolCalls: 1, evidence: 'PTC-1',
		citations: [{ path: 'Plan/A.md', line: 1, quote: '# 新版封面' }] });
});

void test('轻应用沿用只读程序取证和视图写入审批，审批后变更的版本不能落地', async (t) => {
	const { app, cwd, layer, createRun } = await fixture(t);
	const run = await createRun();
	run.task.request.conversationId = randomUUID();
	const ctx = await createRunContext(run.task, { cwd, signal: run.signal, model: run.model, observer: {} }, app.vault.configDir, () => true, false, 'ask');
	const assets = new Map([
		['scribe-app.json', '{"format":1,"version":"1.2.0","title":"检索","view":"view.html","backend":"lookup.js"}'],
		['view.html', '<h2>检索结果</h2>'],
		['lookup.js', 'const row = await tools.Read({file_path:input.path}); return {result:row.ok, citations:[{source:row.source,line:1}]};'],
	]);
	const skillRun = { canUse: () => true, appAsset: (_id: string, file: string) => Promise.resolve(assets.get(file)!) } as unknown as ToolContext['skillRun'];
	const call = { id: 'open-app', name: 'OpenSkillApp', input: { skill: 'fixture', data: { path: 'Plan/A.md' } } };
	const runApp = (approve: ToolContext['approve']) => layer.executor.execute(call, { ...ctx, app, skillRun, approve });
	assert.equal((await layer.executor.execute(call, { ...ctx, app })).isError, true);
	const opened = await runApp(async () => true);
	assert.equal(opened.isError, false, opened.content);
	const reference = opened.content.split('\n').find(line => line.startsWith('::visualize'));
	const ref = JSON.parse(reference!.slice('::visualize'.length)) as { path: string };
	const html = await readFile(join(cwd, ref.path), 'utf8');
	assert.match(html, /scribe-app-data.*"quote":"notes".*<\/script>/u);
	assert.match(html, /<h2>检索结果<\/h2>/u);
	let rejectedPath = '';
	const stale = await runApp(async approval => {
		rejectedPath = approval.target;
		assets.set('view.html', '<h2>新版</h2>');
		return true;
	});
	assert.match(stale.content, /版本已变化/u);
	await assert.rejects(readFile(join(cwd, rejectedPath)), { code: 'ENOENT' });
});

void test('Node 轻应用的上游查询沿用 MCP 审批，拒绝后不发送也不写视图', { skip: !hasMacShellSandbox() }, async (t) => {
	const { app, cwd, layer, createRun } = await fixture(t);
	const run = await createRun();
	run.task.request.conversationId = randomUUID();
	const ctx = await createRunContext(run.task, { cwd, signal: run.signal, model: run.model, observer: {} }, app.vault.configDir, () => true, false, 'ask');
	const assets = new Map([
		['scribe-app.json', JSON.stringify({ format: 2, runtime: 'node', version: '1.2.0', title: '核验', view: 'view.html', backend: 'main.cjs',
			tools: [{ alias: 'receipt', tool: 'Read' }, { alias: 'lookup', server: 'Fixture', tool: 'lookup' }] })],
		['view.html', '<h2>已核验</h2>'],
		['main.cjs', `module.exports = async ({input, tools}) => {
			const receipt = await tools.receipt({file_path:input.path});
			const lookup = await tools.lookup({key:'order'});
			if (!lookup.ok) throw Error(lookup.content);
			return {result:JSON.parse(lookup.content), citations:[{source:receipt.source,line:1}]};
		};`],
	]);
	const skillRun = { canUse: () => true, appAsset: (_id: string, file: string) => Promise.resolve(assets.get(file)!) } as unknown as ToolContext['skillRun'];
	let upstreamCalls = 0;
	const upstream: ToolDefinition = {
		name: 'fixture_lookup', description: '读取上游固定回执', isReadOnly: true,
		mcp: { kind: 'tool', binding: 'stable', label: 'Fixture / lookup' }, inputSchema: { type: 'object' },
		prepare: () => ({ approval: { kind: 'mcp', title: '批准查询', target: 'Fixture / lookup' }, run: () => {
			upstreamCalls++;
			return '{"quantity":73,"receipt":"UP-73"}';
		} }),
	};
	const mcpRun = { resolveAppTool: (server: string, name: string) => server === 'Fixture' && name === 'lookup' ? upstream : undefined } as unknown as ToolContext['mcpRun'];
	const call = { id: 'node-app', name: 'OpenSkillApp', input: { skill: 'fixture', data: { path: 'Plan/A.md' } } };
	const approvals: string[] = [];
	const open = (allow: boolean) => layer.executor.execute(call, { ...ctx, app, mcpRun, skillRun, approve: async approval => {
		approvals.push(approval.kind ?? 'view');
		return allow;
	} });
	assert.match((await open(false)).content, /未批准/u);
	assert.deepEqual(approvals, ['mcp']);
	assert.equal(upstreamCalls, 0);
	const result = await open(true);
	assert.equal(result.isError, false, result.content);
	assert.match(result.content, /"receipt":"UP-73".*"line":1,"quote":"notes"/u);
	assert.deepEqual(approvals, ['mcp', 'mcp', 'view']);
	assert.equal(upstreamCalls, 1);
});

async function fixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-workspace-search-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const cwd = join(root, 'vault');
	const configDir = 'vault-configuration';
	await Promise.all(['Plan', 'Plan2', configDir, '.scribe-ai'].map((dir) => mkdir(join(cwd, dir), { recursive: true })));
	const files = ['Plan/A.md', 'Plan/B.md', 'Plan2/C.md', configDir + '/config.md', '.scribe-ai/history.md'];
	await Promise.all(files.map((path) => writeFile(join(cwd, path), 'notes')));
	await writeFile(join(root, 'external.md'), 'external');
	if (process.platform !== 'win32') {
		await symlink(join(root, 'external.md'), join(cwd, 'Plan', 'Link.md'));
		files.push('Plan/Link.md');
	}
	const observed: Record<string, unknown>[] = [];
	const handler = t.mock.fn(async (options: Record<string, unknown>) => {
		observed.push(options);
		return options.query === '[missing]' ? 'No matches found.' : JSON.stringify([...files, '../external.md']);
	});
	const handlers = new Map([['search', { handler }]]);
	const app = { vault: { configDir, getFileByPath: () => null }, cli: { handlers } } as unknown as ToolContext['app'];
	const layer = createToolLayer(undefined, undefined, undefined, undefined, app);
	const task: Task = {
		id: 'test', request: { conversationId: 'test', instruction: '帮我搜索笔记', refs: [{ path: 'Plan/B.md', lines: [1, 1] }] },
		status: 'running', createdAt: 0, updatedAt: 0,
	};
	const signal = new AbortController().signal;
	const createRun = (intent?: 'plan' | 'review', sideChat = false, enabled = true) =>
		createRunContext({ ...task, request: { ...task.request, intent } },
			{ cwd, signal, model: { providerId: 'test', model: 'test' }, observer: {} }, app.vault.configDir,
			() => enabled, sideChat, 'ask');
	const execute = async (input: unknown, run = createRun()) => layer.executor.execute({ id: 'search', name: obsidianSearchToolName, input },
		{ app, cwd, signal, task, readFiles: new Map(), readDelivery: createReadDelivery(), permissions: (await run).permissions });
	return { app, cwd, createRun, execute, handlers, layer, observed };
}

void test('ordinary chat passes combined native queries through in the active vault and returns only permitted Markdown paths', async (t) => {
	const { createRun, execute, layer, observed } = await fixture(t);
	const request = await createContextBuilder(layer.registry).build(await createRun(), [], 100_000);
	assert.ok(request.tools.some(({ name }) => name === obsidianSearchToolName));
	const toolsPolicy = /<tools>([\s\S]*?)<\/tools>/u.exec(request.system ?? '')?.[1];
	const nativeSearch = toolsPolicy?.split('。').find((line) => line.includes(obsidianSearchToolName));
	assert.match(nativeSearch ?? '', /标签.*属性/u);

	for (const query of [
		'tag:#AI', '[/^scribe$/]', '[/./:/^acsd$/]',
		'(tag:#AI OR tag:#研究) [duration:>5] -[status:archived] section:(视频 解析)',
		'path:"Plan/" file:"A" (block:(AI 摘要) OR task-todo:审核)',
	]) {
		const result = await execute({ query, path: 'Plan/', i: '根据需求找笔记' });
		assert.equal(result.isError, false);
		assert.deepEqual(JSON.parse(result.content), { query, folder: 'Plan', total: 1, paths: ['Plan/A.md'] });
	}
	assert.equal(observed.length, 5);
	assert.deepEqual(observed[3], {
		query: '(tag:#AI OR tag:#研究) [duration:>5] -[status:archived] section:(视频 解析)', path: 'Plan', format: 'json',
	});
	for (const query of ['file:notes', 'content:"tag:#AI [scribe]"', '/tag:#AI/', 'file:notes "[scribe]"']) {
		assert.equal((await execute({ query })).isError, true);
	}
	assert.equal((await execute({ query: '[scribe]', path: '../' })).isError, true);
	assert.equal(observed.length, 5);
	assert.deepEqual(JSON.parse((await execute({ query: '[missing]' })).content), { query: '[missing]', total: 0, paths: [] });
});

void test('native search follows read-only chat eligibility and disappears when the core engine is unavailable', async (t) => {
	const { createRun, execute, handlers, layer, observed } = await fixture(t);
	const builder = createContextBuilder(layer.registry);
	for (const run of [await createRun('plan'), await createRun(undefined, true)]) {
		assert.ok((await builder.build(run, [], 100_000)).tools.some(({ name }) => name === obsidianSearchToolName));
	}
	for (const run of [await createRun('review'), await createRun(undefined, false, false)]) {
		assert.ok(!(await builder.build(run, [], 100_000)).tools.some(({ name }) => name === obsidianSearchToolName));
		assert.equal((await execute({ query: 'tag:#AI' }, Promise.resolve(run))).isError, true);
	}
	handlers.delete('search');
	assert.ok(!(await builder.build(await createRun(), [], 100_000)).tools.some(({ name }) => name === obsidianSearchToolName));
	assert.equal((await execute({ query: 'tag:#AI' })).isError, true);
	assert.deepEqual(observed, []);
});

void test('同批结构查询有一条语法错误时整组转串行，有效查询仍取得结果', async t => {
	const { app, createRun, layer, observed } = await fixture(t);
	const ctx = { ...await createRun(), app };
	const calls = ['tag:#AI', 'file:notes'].map((query, i) => ({ name: obsidianSearchToolName, id: String(i), input: { query } }));
	assert.equal(await layer.executor.prepareConcurrentGroup!(calls, ctx), undefined);
	assert.equal(observed.length, 0);
	assert.equal((await layer.executor.execute(calls[0]!, ctx)).isError, false);
	assert.equal((await layer.executor.execute(calls[1]!, ctx)).isError, true);
});

void test('跨笔记取证按原始行号保留重复字段、缺失字段和小节，拒绝选区外资料', async (t) => {
	const { cwd, execute } = await fixture(t);
	const rows = ['---', '负责人: 甲', '负责人: 乙', '条目:', '  - 一', '  - 二', '---', '# 记录', '决定', '----', '同意。', '```', '## 伪标题', '```', '## 另节'];
	await writeFile(join(cwd, 'Plan/A.md'), rows.join('\r\n'));
	type Field = { state: string; matches: { value?: string; firstLine: number; lastLine: number }[] };
	const data = JSON.parse((await execute({ query: 'tag:#AI', properties: ['负责人', '条目', '日期'], sections: ['决定'], path: 'Plan' })).content) as
		{ paths: string[]; notes: [{ version: string; fields: [Field, Field, Field, Field] }] };
	assert.deepEqual(data.paths, ['Plan/A.md']);
	const [owners, items, missing, section] = data.notes[0].fields;
	assert.equal(owners.state, 'multiple');
	assert.deepEqual(owners.matches.map(item => [item.value, item.firstLine]), [['甲', 2], ['乙', 3]]);
	assert.deepEqual(items.matches[0], { firstLine: 4, lastLine: 6, quote: rows.slice(3, 6).join('\n') });
	assert.equal(missing.state, 'missing');
	assert.equal(section.matches[0]!.firstLine, 9);
	assert.equal(section.matches[0]!.lastLine, 14);
	assert.match(data.notes[0].version, /^[a-f0-9]{64}$/u);
});

void test('历史出处保留交付时的行，并在换版、授权收窄和路径失效时重新核对', async (t) => {
	const { app, cwd, createRun } = await fixture(t);
	const run = await createRun();
	const { readTool } = await import('../readTools');
	const { fileFingerprint } = await import('../support/fileAccess');
	const target = 'Plan/A.md';
	const original = '页首\n旧条款\n末行';
	await writeFile(join(cwd, target), original);
	const base: ToolContext = { ...run, app };
	const read = async (file: string, offset?: number, limit?: number) => (await readTool.prepare({ file_path: file, offset, limit }, base)).run();
	const result = await read(target, 2, 1);
	assert.ok(typeof result === 'object' && 'fileRead' in result && result.fileRead);
	base.noteSourceMessages = () => [{ role: 'tool', toolName: 'Read', isError: false, ...result },
		{ role: 'tool', toolName: 'Read', isError: true, ...result },
		{ after: 0, key: 'selected-note-receipt', section: { tag: 'system-reminder', text: '', source: { kind: 'file', path: target, fingerprint: fileFingerprint(original) } }, selectedNoteText: original }];
	const historical = async (key: string, offset?: number, limit?: number) => {
		const value = await read(key, offset, limit);
		assert.equal(typeof value, 'string');
		return JSON.parse(value as string) as { entries: { id: string }[]; changed: boolean; original: unknown[] };
	};
	const entries = (await historical('note-source:list')).entries;
	assert.equal(entries.length, 2);
	const id: string = entries[0]!.id;
	await writeFile(join(cwd, target), '页首\n新条款\n末行');
	const recovered = await historical(id, 2, 1);
	assert.equal(recovered.changed, true);
	assert.deepEqual(recovered.original, [{ line: 2, text: '旧条款' }]);
	assert.deepEqual((await historical(entries[1]!.id, 2, 1)).original, recovered.original);
	base.permissions = { ...base.permissions, canRead: () => false };
	assert.deepEqual((await historical('note-source:list')).entries, []);
	await assert.rejects(read(id), /出处/u);
});

void test('自然问题只推断用户点名的字段，完整取证后可核验一次同版，换版、主动分页和编辑仍普通读取', async (t) => {
	const { cwd, createRun, app, layer } = await fixture(t);
	const task = await createRun();
	task.task.request.instruction = '只交付表格，给出负责人、决定原文和行号。';
	const target = 'Plan/A.md';
	const original = '---\n负责人: 甲\n私有属性: 不应推断\n---\n## 决定\n批准。\n## 补充\n负责人改为乙。';
	await writeFile(join(cwd, target), original);
	const indexed = { ...app, metadataCache: { getFileCache: () => ({
		frontmatter: { '负责人': '过期的缓存值', '私有属性': '不应推断' }, headings: [{ heading: '决定' }],
	}) }, vault: { ...app.vault, getFileByPath: () => ({ path: target }), readBinary: () => import('node:fs/promises').then(fs => fs.readFile(join(cwd, target))) } } as unknown as typeof app;
	const base: ToolContext = { ...task, app: indexed, allowEvidenceConfirmation: true };
	const search = () => layer.executor.execute({ id: 'search', name: obsidianSearchToolName, input: { query: 'tag:#AI', path: 'Plan' } }, base);
	const read = (options = {}) => layer.executor.execute({ id: 'read', name: 'Read', input: { file_path: target, ...options } }, base);
	const result = await search();
	assert.equal(result.isError, false);
	assert.match(result.content, /"complete":true/u);
	assert.match(result.content, /"firstLine":8,"lastLine":8,"quote":"负责人改为乙。"/u);
	assert.doesNotMatch(result.content, /私有属性|过期的缓存值/u);
	const confirmation = await read();
	assert.match(confirmation.content, /"verification"/u);
	assert.equal(confirmation.fileRead, undefined);
	assert.equal(base.readFiles.size, 0);
	assert.match((await read()).content, /3\t私有属性/u);
	await search();
	assert.match((await read({ offset: 3, limit: 1 })).content, /3\t私有属性/u);
	await writeFile(join(cwd, target), original + '\n新增');
	assert.match((await read()).content, /9\t新增/u);
	task.task.request.instruction = '读全文后更新负责人';
	await search();
	assert.match((await read()).content, /9\t新增/u);
});

void test('压缩后仅内联唯一旧行，遇到歧义、路径不符或授权变动时停止自动交付', async (t) => {
	const { cwd, createRun, app } = await fixture(t);
	const { readTool } = await import('../readTools');
	const { requestedHistoricalLine } = await import('../noteSources');
	const run = await createRun(), path = 'Plan/A.md';
	run.task.request.instruction = '上轮阅读的原始版本，第2行逐字写了什么？当前版是否已变？';
	run.task.request.refs = [];
	const ctx: ToolContext = { ...run, app };
	await writeFile(join(cwd, path), '前言\n旧版决定\n末行');
	const page = await (await readTool.prepare({ file_path: path, offset: 2, limit: 1 }, ctx)).run();
	assert.ok(typeof page === 'object' && 'fileRead' in page);
	const receipt = { role: 'tool' as const, toolName: 'Read', isError: false, ...page };
	ctx.noteSourceMessages = () => [receipt, receipt];
	await writeFile(join(cwd, path), '前言\n新版决定\n末行');
	const historical = await requestedHistoricalLine(ctx);
	assert.ok(historical);
	assert.match(historical.text, /"original":"旧版决定"/u);
	const versions = JSON.parse(historical.text) as { originalVersion: string; currentVersion: string };
	assert.equal(versions.originalVersion, receipt.fileRead.fingerprint);
	assert.notEqual(versions.originalVersion, versions.currentVersion);
	assert.match(historical.text, /"changed":true,"currentLine":"新版决定"/u);
	await historical.beforeSend();
	run.history = [{ role: 'user', content: '早期工作记录'.repeat(10_000) }, { role: 'assistant', content: '已记' }];
	run.noteSourceMessages = ctx.noteSourceMessages;
	const builder = createContextBuilder({ all: () => [readTool], find: name => name === 'Read' ? readTool : undefined }, app);
	const question = taskMessage(run.task.request);
	const reread = await (await readTool.prepare({ file_path: path, offset: 2, limit: 1 }, ctx)).run();
	assert.ok(typeof reread === 'object' && 'fileRead' in reread);
	const again = await builder.build(run, [question, { role: 'assistant', content: '', toolCalls: [
		{ id: 'again', name: 'Read', input: { file_path: path, offset: 2, limit: 1 } }] },
		{ ...reread, role: 'tool', toolName: 'Read', toolCallId: 'again', isError: false }], 25_000);
	assert.ok(again.contextCompactionId);
	assert.ok(again.messages.some(m => m.promptSections?.some(s => s.text.includes('"original":"旧版决定"'))));
	assert.ok(again.messages.some(m => m.role === 'tool' && m.content.includes('新版决定')));
	const recordedText = '留存以下工作记录，只回复“已记”。\n' + '记录正文仍在本地。'.repeat(350);
	run.history.push(taskMessage({ ...run.task.request, instruction: recordedText }), { role: 'assistant', content: '已记' });
	run.task.request.instruction += '以当时读到的版本为准。';
	const focused = await builder.build(run, [taskMessage(run.task.request)], 50_000);
	assert.ok(focused.contextCompactionId);
	assert.ok(focused.messages.some(m => m.content.includes('已在聊天中留存')));
	assert.ok(focused.messages.every(m => !m.content.includes('记录正文仍在本地')));
	assert.match(run.history.at(-2)!.content, /记录正文仍在本地/u);
	run.task.request.instruction += '同时汇总我的工作记录。';
	const combined = await builder.build(run, [taskMessage(run.task.request)], 50_000);
	assert.ok(combined.messages.some(m => m.content.includes('记录正文仍在本地')));
	await writeFile(join(cwd, path), '另一次改动');
	await assert.rejects(historical.beforeSend());
	ctx.noteSourceMessages = () => [receipt, { ...receipt, fileRead: { ...receipt.fileRead, fingerprint: 'a'.repeat(64) } }];
	assert.equal(await requestedHistoricalLine(ctx), undefined);
	ctx.noteSourceMessages = () => [receipt, { ...receipt, content: '其他笔记\n1\t前言',
		fileRead: { ...receipt.fileRead, path: join(cwd, 'Plan/B.md'), start: 0, end: 1 } }];
	assert.equal(await requestedHistoricalLine(ctx), undefined);
	ctx.noteSourceMessages = () => [receipt];
	run.task.request.instruction = '上轮旧版 `Plan2/A.md` 的第2行？';
	assert.equal(await requestedHistoricalLine(ctx), undefined);
	run.task.request.instruction = '上轮旧版 `Plan/A.md` 的第2行？';
	assert.ok(await requestedHistoricalLine(ctx));
	ctx.permissions = { ...ctx.permissions, canRead: () => false };
	assert.equal(await requestedHistoricalLine(ctx), undefined);
	await assert.rejects(historical.beforeSend());
});
