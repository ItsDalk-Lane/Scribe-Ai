import { createRequestToolScope } from '../toolScope';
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
	const unchanged = JSON.parse((await verify()).content) as { verified?: boolean; count?: number; citations?: unknown; codeIgnored?: boolean };
	assert.equal(unchanged.codeIgnored, true);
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
	assert.match(stale.content, /version changed/u);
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
	// 轻应用的工具清单不能为模型请求未授权的外部目标另开通道。
	const restricted = await layer.executor.execute(call, { ...ctx, app, mcpRun, skillRun,
		toolScope: createRequestToolScope({ direct: ['OpenSkillApp', 'Read', 'call_tool'] }),
		approve: async () => { approvals.push('unexpected'); return true; },
	});
	assert.equal(restricted.isError, true);
	assert.match(restricted.content, /not offered/u);
	assert.equal(approvals.length, 0);
	assert.equal(upstreamCalls, 0);
	const open = (allow: boolean) => layer.executor.execute(call, { ...ctx, app, mcpRun, skillRun,
		toolScope: createRequestToolScope({ direct: ['OpenSkillApp', 'Read', 'call_tool'], channelTargets: [upstream.name] }), approve: async approval => {
		approvals.push(approval.kind ?? 'view');
		return allow;
	} });
	assert.match((await open(false)).content, /did not approve/u);
	assert.deepEqual(approvals, ['mcp']);
	assert.equal(upstreamCalls, 0);
	const result = await open(true);
	assert.equal(result.isError, false, result.content);
	assert.match(result.content, /"receipt":"UP-73".*"line":1,"quote":"notes"/u);
	assert.deepEqual(approvals, ['mcp', 'mcp', 'view']);
	assert.equal(upstreamCalls, 1);

	// 上游已经完成。用户随后拒绝保存视图时，仍能从独立的审批和审计记录核对这一事实。
	const decisions: string[] = [];
	const audits: unknown[] = [];
	let viewPath = '';
	const declined = await layer.executor.execute(call, { ...ctx, app, mcpRun, skillRun,
		async approve(preview) {
			if (preview.kind === 'mcp') return true;
			viewPath = preview.target;
			return false;
		},
		async recordApproval(row) {
			if (row.phase === 'decision' && row.toolName === upstream.name) decisions.push(row.approvalId);
		},
		async recordAudit(row) {
			if (row.kind === 'tool' && row.tool === upstream.name) audits.push([row.phase, row.approvalId, row.ok]);
		},
	});
	assert.equal(declined.isError, true);
	assert.equal(upstreamCalls, 2);
	assert.ok(viewPath);
	await assert.rejects(readFile(join(cwd, viewPath)), { code: 'ENOENT' });
	assert.equal(decisions.length, 1);
	assert.notEqual(declined.approvalId, decisions[0]);
	assert.deepEqual(audits, [['start', decisions[0], undefined], ['end', decisions[0], true]]);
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
	assert.match(nativeSearch ?? '', /tags.*properties/u);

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
	await assert.rejects(read(id), /source/u);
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
	assert.ok(focused.messages.some(m => m.content.includes('already saved in chat')));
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

void test('短字段 16 篇一次查完，长小节按字节分页且路径、引文和续页一致', async t => {
	const { handlers, execute, cwd } = await fixture(t);
	const paths = Array.from({ length: 16 }, (_, i) => 'Plan/数据' + (i + 1) + '.md');
	handlers.set('search', { handler: t.mock.fn(async (_options: Record<string, unknown>) => JSON.stringify(paths)) });
	await Promise.all(paths.map((path, i) =>
		writeFile(join(cwd, path), '---\n状态: 已确认' + i + '\n---\n# 记录\n' + '原'.repeat(472) + '🌱' + i)));
	type Page = { notes: { path: string; fields: { matches: { quote: string; firstLine: number }[] }[] }[];
		paths: string[]; nextOffset?: number; complete: boolean };
	const page = async (options: object) => {
		const result = await execute({ query: 'tag:#项目', ...options });
		assert.equal(result.isError, false, result.content.slice(0, 100));
		return JSON.parse(result.content) as Page;
	};
	const short = await page({ properties: ['状态'] });
	assert.deepEqual(short.paths, paths);
	assert.equal(short.notes.length, 16);
	assert.equal(short.nextOffset, undefined);
	assert.ok(short.complete);
	let offset: number | undefined = 0;
	const all: string[] = [];
	while (offset !== undefined) {
		const rows = await page({ sections: ['记录'], offset });
		assert.ok(rows.paths.length && rows.paths.length < 16 && rows.complete);
		assert.deepEqual(rows.notes.map(note => note.path), rows.paths);
		assert.ok(Buffer.byteLength(JSON.stringify(rows.notes)) < 12_050);
		for (const note of rows.notes) {
			const match = note.fields[0]?.matches[0];
			assert.equal(match?.firstLine, 4);
			assert.ok(match?.quote.endsWith('🌱' + all.length));
			all.push(note.path);
		}
		assert.ok(rows.nextOffset === undefined || rows.nextOffset === all.length);
		offset = rows.nextOffset;
	}
	assert.deepEqual(all, paths);
});

void test('只读脚本显式全量搜索复用顺序，独立查询仍实时执行，提前结束保留缺口', async t => {
	const { app, handlers, cwd, layer, createRun } = await fixture(t);
	const paths = Array.from({ length: 66 }, (_, i) => 'Plan/条' + (i + 1) + '.md');
	await Promise.all(paths.map((path, i) => writeFile(join(cwd, path), '---\n状态: ' + (i + 1) + '\n---')));
	const handler = t.mock.fn(async (_options: Record<string, unknown>) => JSON.stringify([...paths].reverse().concat(
		'Plan/条1.md', 'Plan/B.md', 'Plan2/C.md', '../other.md', '.scribe-ai/history.md')));
	handlers.set('search', { handler });
	const run = await createRun();
	const script = (code: string) => layer.executor.execute({ id: 'scan', name: 'run_code', input: { code } },
		{ ...run, app, programmaticConcurrency: 4 });
	const input = '{query:"tag:#管理",path:"Plan",properties:["状态"]}';
	const code = `const titles = [], quotes = []; for await (const page of tools.SearchPages(${input})) {
		const data = JSON.parse(page.content);
		if (!data.complete) throw Error('有缺口');
		for(const note of data.notes){titles.push(note.path); quotes.push(note.fields[0].matches[0].quote);}
	} return {titles,quotes};`;
	const result = await script(code);
	assert.equal(result.isError, false, result.content);
	assert.deepEqual(JSON.parse(result.content), { result: { titles: paths, quotes: paths.map((_, i) => '状态: ' + (i + 1)) }, citations: [], toolCalls: 5 });
	assert.equal(handler.mock.callCount(), 2);
	const partial = await script(`for await (const page of tools.SearchPages(${input})) return page.paths.length;`);
	assert.equal(partial.isError, false, partial.content);
	assert.match((JSON.parse(partial.content) as { incomplete: { guidance: string } }).incomplete.guidance, /SearchPages.*for await/u);
	assert.equal((JSON.parse(partial.content) as { incomplete: { gaps: number } }).incomplete.gaps, 1);
	assert.equal(handler.mock.callCount(), 3);
	const current = await script(`let offset=0, n=0;do {const page = await tools.ObsidianSearch({...${input},offset});
		n+=page.paths.length; offset=page.nextOffset;}while(offset); return n;`);
	assert.equal(current.isError, false, current.content);
	assert.equal(handler.mock.callCount(), 8);
	const skip = await script(`for await (const page of tools.SearchPages({...${input},offset:3})) return 1;`);
	assert.equal(skip.isError, true);
	assert.equal(handler.mock.callCount(), 8);
	const repeat = await script(`for await (const page of tools.SearchPages(${input})) {}
		for await (const page of tools.SearchPages(${input})) return page.paths.length;`);
	assert.equal(repeat.isError, false, repeat.content);
	assert.deepEqual((JSON.parse(repeat.content) as { incomplete?: { pending: object[] } }).incomplete?.pending,
		[{ tool: 'SearchPages', step: 6, nextOffset: 16 }]);
	assert.equal(handler.mock.callCount(), 11);
});

void test('批量搜索拒绝中途更换搜索入口、成员、文件版本、工作区、链接或行权限', async t => {
	const { app, handlers, cwd, layer, createRun } = await fixture(t);
	const files = Array.from({ length: 103 }, (_, i) => 'Plan/记' + (i + 1) + '.md');
	await Promise.all(files.map(path => writeFile(join(cwd, path), '原文')));
	const query = 'for await(const page of tools.SearchPages({query:"tag:#笔记"})){}return "已查全";';
	for (const change of ['插入', '删除', '改名', '换版', '换权限', '收窄到行', '换目录', '换入口', '换链接', '换查询', '插话']) {
		if (change === '换链接' && process.platform === 'win32') continue;
		const run = await createRun();
		const matches = files.slice();
		const setHandler = () => handlers.set('search', { handler: t.mock.fn(async (_options: Record<string, unknown>) => JSON.stringify(matches)) });
		setHandler();
		const code = change === '换查询' ? 'const args={query:"tag:#笔记"};for await(const page of tools.SearchPages(args)){args.query="tag:#另一批";}return 1;' : query;
		const previous = run.permissions.canRead.bind(run.permissions);
		let pages = 0;
		const steering = new AbortController();
		const result = await layer.executor.execute({ id: 'scan', name: 'run_code', input: { code } }, { ...run, app, programmaticSteering: steering.signal,
			async recordAudit(event) {
				if (event.kind !== 'tool' || event.phase !== 'end' || event.tool !== obsidianSearchToolName || ++pages !== 1) return;
				const path = join(cwd, files[50]!);
				if (change === '插入') matches.unshift('Plan/A.md');
				if (change === '删除') matches.shift();
				if (change === '改名') matches[0] = 'Plan/A.md';
				if (change === '换版') await writeFile(join(cwd, files[0]!), '已交付过的文件换版');
				if (change === '换权限') run.permissions.canRead = p => p !== path && previous(p);
				if (change === '收窄到行') run.permissions.readLines = p => p === path ? [1, 1] : undefined;
				if (change === '换目录') run.task.request.workspace = { mode: 'directory', path: join(cwd, 'Plan') };
				if (change === '换入口') setHandler();
				if (change === '插话') steering.abort();
				if (change === '换链接') {
					await rm(path);
					await symlink(join(cwd, '..', 'external.md'), path);
				}
			} });
		assert.equal(result.isError, true, change + result.content);
		if (change === '插话') assert.equal(pages, 1);
		assert.doesNotMatch(result.content, /已查全|已交付过的文件换版|external\.md/u);
		if (change === '换链接') {
			await rm(join(cwd, files[50]!));
			await writeFile(join(cwd, files[50]!), '原文');
		}
	}
});

void test('整页交付前重新核对每一份笔记的授权，未请求正文时也复核路径', async t => {
	const { app, cwd, handlers, layer, createRun } = await fixture(t);
	const files = ['Plan/A.md', 'Plan/Z.md'];
	for (const path of files) await writeFile(join(cwd, path), '---\n状态: 复核记录\n---\n');
	handlers.set('search', { handler: t.mock.fn(async (_args: Record<string, unknown>) => JSON.stringify(files)) });
	for (const readFields of [true, false]) {
		const run = await createRun();
		const selection = readFields ? ',properties:["状态"]' : '';
		const code = 'for await (const p of tools.SearchPages({query:"tag:#笔记"' + selection + '})) return p.paths;';
		let changed = false;
		const reply = await layer.executor.execute({ id: 'scan', name: 'run_code', input: { code } }, {
			...run, app, permissions: { ...run.permissions, readLines: path => changed && path === join(cwd, 'Plan/A.md') ? [1, 1] : undefined },
			projectRules: {
				async include(path) {
					if (readFields && path === join(cwd, 'Plan/Z.md')) changed = true;
					return false;
				},
				context: () => '', incomplete: () => false,
			},
			recordAudit: async event => {
				if (!readFields && event.kind === 'tool' && event.tool === obsidianSearchToolName && event.phase === 'end') changed = true;
			},
		});
		assert.ok(changed);
		assert.equal(reply.isError, true, reply.content);
		assert.match(reply.content, /readable range/u);
		assert.doesNotMatch(reply.content, /Plan\/A\.md|复核记录/u);
	}
});

void test('轻应用的聊天限制优先于参数校验，非法输入不会读取资源或打开审批', async t => {
	const { layer, app, createRun } = await fixture(t);
	const run = await createRun();
	run.task.request.conversationId = randomUUID();
	let reads = 0;
	const skillRun = { canUse: () => true, appAsset: async () => { reads++; return ''; } } as unknown as ToolContext['skillRun'];
	const tool = layer.registry.find('OpenSkillApp')!;
	const ctx = { ...run, app, skillRun, approve: async () => assert.fail('不应审批') };
	const rejected = tool.prepare(null, { ...ctx, sideChat: true });
	assert.ok(rejected instanceof Promise);
	await assert.rejects(rejected, /cannot open mini apps/u);
	for (const input of [{ skill: 'app', data: [] }, { skill: 'app', tools: ['Write'] },
		{ skill: 'app', data: { text: '大'.repeat(1400) } }, { skill: 'app', data: { a: NaN } }]) {
		const result = await layer.executor.execute({ id: 'bad', name: tool.name, input }, ctx);
		assert.equal(result.isError, true);
	}
	assert.equal(reads, 0);
});
