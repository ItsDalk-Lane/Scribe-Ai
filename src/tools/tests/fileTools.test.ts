import assert from 'node:assert/strict';
import fs, { link, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { RE2JS } from 're2js';
import type { App, TFile } from 'obsidian';
import type { Message, ModelService, ModelResponse, ToolApproval, ToolContext } from '../../types';
import { contextOf } from '../../orchestration/annotations/locate';
import { createAnnotations } from '../../orchestration/annotations/service';
import { reviewToolApproval } from '../../orchestration/policies/approvalReview';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createPermissionPolicy } from '../../orchestration/policies/permissions';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import { isMainEntry } from '../../orchestration/storage/taskStore';
import { createReadDelivery } from '../../runtime/readDelivery';
import { backupTools } from '../backupTools';
import { defineTool, objectSchema } from '../defineTool';
import { createToolExecutor } from '../executor';
import { JobOutputRing } from '../external/jobOutput';
import { createToolLayer, createToolRegistry } from '../index';
import { readTool, readTools } from '../readTools';
import { checkedProgramCitations } from '../programmaticRead';
import { searchTools } from '../searchTools';
import { isWithinPath, resolveToolPath } from '../support/pathUtils';
import { runReadProgram } from '../support/ptcSandbox';
import { writeTools } from '../writeTools';

async function fileToolsFixture(testContext: TestContext) {
	const directory = await mkdtemp(join(await realpath(tmpdir()), 'scribe-file-tools-'));
	testContext.after(() => rm(directory, { recursive: true, force: true }));
	const cwd = join(directory, 'vault');
	const outside = join(directory, 'outside');
	await Promise.all([mkdir(cwd), mkdir(outside)]);
	const usedVaultApi = new Set<string>();
	const app = { fileManager: {
		async trashFile(file: TFile) {
			usedVaultApi.add('trashFile');
			await rename(join(cwd, file.path), join(directory, 'trashed'));
		},
	}, vault: {
		configDir: 'test-config',
		getFileByPath: (path: string) => path === 'note.md' ? { path } : null,
		readBinary(file: TFile) {
			usedVaultApi.add('readBinary');
			return readFile(join(cwd, file.path));
		},
		async process(file: TFile, update: (source: string) => string) {
			usedVaultApi.add('process');
			const path = join(cwd, file.path);
			await writeFile(path, update(await readFile(path, 'utf8')));
		},
		async create(path: string, text: string) {
			usedVaultApi.add('create');
			await writeFile(join(cwd, path), text, { flag: 'wx' });
		},
	} } as unknown as App;
	const permitted = (path: string) => isWithinPath(cwd, path) || isWithinPath(outside, path);
	const context: ToolContext = {
		cwd,
		app,
		signal: new AbortController().signal,
		readFiles: new Map(),
		readDelivery: createReadDelivery(),
		task: { id: 'test', request: { conversationId: 'test', instruction: '', refs: [] }, status: 'running', createdAt: 0, updatedAt: 0 },
		permissions: { canRead: permitted, canWrite: permitted, canCallTool: () => true, canSendOutbound: () => true },
	};
	const tools = new Map([...readTools(), ...writeTools(), ...backupTools()].map((tool) => [tool.name, tool]));
	const prepare = async (name: string, input: unknown) => {
		const tool = tools.get(name);
		assert.ok(tool);
		return tool.prepare(input, context);
	};
	const run = async (name: string, input: unknown) => {
		const output = await (await prepare(name, input)).run();
		if (typeof output === 'string') return output;
		if ('fileRead' in output) {
			const message: Message = { role: 'tool', content: output.content };
			context.readDelivery.remember(message, output.fileRead);
			context.readDelivery.accept([message]);
		}
		return output.content;
	};
	return { directory, cwd, outside, usedVaultApi, context, prepare, run };
}

void test('路径引用检查所有已读版本，明确的来源编号仍只核对对应原文', () => {
	const path = 'versions.md';
	const sources = new Map([
		[1, { path, lines: new Map([[7, '旧记录'], [9, '相同']]) }],
		[2, { path, lines: new Map([[8, '另页']]) }],
		[3, { path, lines: new Map([[7, '新记录'], [9, '相同']]) }],
	]);
	for (const ref of [{ path, line: 7 }, { path, line: 7, quote: '旧记录' }, { source: 3, line: 7, text: '旧记录' },
		{ source: 4, path, line: 9 }, { path, line: 6 }]) {
		assert.throws(() => checkedProgramCitations([ref], sources), /Cite a full line/u);
	}
	assert.deepEqual(checkedProgramCitations([{ source: 3, line: 7 }, { path, line: 9 }, { source: 1, line: 9 }, { path, line: 8 }], sources),
		[{ path, line: 7, quote: '新记录' }, { path, line: 9, quote: '相同' }, { path, line: 8, quote: '另页' }]);
});

void test('混合换行、空行及末尾换行保持全文件行数、原行号和只读引用一致', async t => {
	const { cwd, context, prepare } = await fileToolsFixture(t);
	const path = join(cwd, 'mixed.md');
	await writeFile(path, '甲\r\n乙\r\r丙\n\n末行\r');
	const read = await (await prepare('Read', { file_path: 'mixed.md', offset: 2, limit: 3 })).run();
	assert.ok(typeof read !== 'string' && 'fileRead' in read);
	assert.equal(read.content, 'mixed.md (lines 2–4)\n2\t乙\n3\t\n4\t丙');
	assert.deepEqual(read.fileRead, { path, fingerprint: context.readFiles.get(path), start: 1, end: 4, lineCount: 6 });
	context.readFiles.clear();
	const { executor } = createToolLayer();
	const result = await executor.execute({ id: 'range', name: 'run_code', input: { code: `
		const a = await tools.Read({file_path:'mixed.md',offset:2,limit:3});
		const b = await tools.Read({file_path:'mixed.md',offset:6,limit:1});
		return {result:[a.lines.length,b.lines.length],citations:[{source:a.source,line:4},{source:b.source,line:6}]};
	` } }, context);
	assert.equal(result.isError, false, result.content);
	const output = JSON.parse(result.content) as { result: number[]; citations: unknown[]; reusedReads: number };
	assert.deepEqual(output.result, [3, 1]);
	assert.deepEqual(output.citations, [{ path: 'mixed.md', line: 4, quote: '丙' }, { path: 'mixed.md', line: 6, quote: '末行' }]);
	assert.equal(output.reusedReads, 1);
	assert.equal(context.readFiles.size, 0);
});

void test('连续范围读取可回跳和越界，文件换版后重算行号，收窄授权后不交付整文件凭据', async t => {
	const { cwd, context, prepare } = await fileToolsFixture(t);
	const path = join(cwd, 'range.md');
	context.readCursor = {};
	const read = async (offset: number) => (await prepare('Read', { file_path: 'range.md', offset, limit: 1 })).run();
	await writeFile(path, '第一行\r\n二\r三\n\n五');
	for (const [n, line] of [[1, '第一行'], [3, '三'], [4, ''], [2, '二'], [5, '五']] as const) {
		const result = await read(n);
		assert.ok(typeof result !== 'string' && 'fileRead' in result);
		assert.equal(result.fileRead.lineCount, 5);
		assert.ok(result.content.endsWith(`\n${n}\t${line}`));
	}
	const text = async (n: number) => {
		const result = await read(n);
		assert.ok(typeof result === 'string');
		return result;
	};
	assert.match(await text(99), /no readable lines/u);
	await writeFile(path, '甲\n乙\r丙\n');
	const changed = await read(2);
	assert.ok(typeof changed !== 'string' && 'fileRead' in changed);
	assert.equal(changed.fileRead.lineCount, 3);
	assert.ok(changed.content.endsWith('\n2\t乙'));
	context.permissions.readLines = () => [1, 1];
	assert.match(await text(2), /no readable lines/u);
	assert.match(await text(1), /1\t甲$/u);
});

void test('大量精确引用二分查找时保留首个范围，整文件授权覆盖行限制且不修改调用方顺序', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const refs = Array.from({ length: 120 }, (_, i) => ({ path: `item-${119 - i}.md`, lines: [i + 1, i + 1] as [number, number] }));
	const original = structuredClone(refs);
	const policy = await createPermissionPolicy(cwd, context.app.vault.configDir, [...refs, ...[...refs].reverse().map(ref => ({
		...ref, lines: [200, 200] as [number, number],
	})), { path: 'item-3.md' }], undefined, 'ask', true, undefined, undefined, true);
	for (const ref of refs) {
		const path = join(cwd, ref.path);
		assert.deepEqual(policy.readLines?.(path), ref.path === 'item-3.md' ? undefined : ref.lines);
		assert.ok(policy.canRead(path));
		assert.equal(policy.canWrite(path), false);
	}
	for (const missing of ['000.md', 'item-12a.md', 'z.md']) assert.equal(policy.canRead(join(cwd, missing)), false);
	assert.deepEqual(refs, original);
});

void test('单个引用与排序后的精确引用对路径段和近似文件名采用相同的授权边界', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const target = { path: '资料.md', lines: [3, 4] as [number, number] };
	for (const refs of [[target], [{ path: 'Z.md' }, target, { path: '.hidden.md' }, { ...target, lines: [5, 6] as [number, number] }]]) {
		const policy = await createPermissionPolicy(cwd, context.app.vault.configDir, refs, undefined, 'ask', true, undefined, undefined, true);
		for (let round = 0; round < 2; round++) {
			for (const suffix of ['/资料.md', '//资料.md', '/./资料.md', '/子目录/../资料.md', '/资料.md/']) {
				assert.equal(policy.canRead(cwd + suffix), true);
				assert.deepEqual(policy.readLines?.(cwd + suffix), target.lines);
				assert.equal(policy.canWrite(cwd + suffix), false);
			}
			for (const suffix of ['/../资料.md', '/.../资料.md', '/资料.md/..', '/资料.md/子目录', '/资料.md.bak']) {
				assert.equal(policy.canRead(cwd + suffix), false);
				assert.equal(policy.readLines?.(cwd + suffix), undefined);
			}
		}
	}
});

void test('创建行授权时仍核对真实目标，普通目录换成库外链接后不能沿用先前的范围', async t => {
	const { cwd, outside, context } = await fileToolsFixture(t);
	const folder = join(cwd, '来源');
	const path = join(folder, '正文.md');
	const refs = [{ path: '来源/正文.md', lines: [2, 3] as [number, number] }, { path: '来源/未建.md' }];
	const create = () => createPermissionPolicy(cwd, context.app.vault.configDir, refs, undefined, 'ask', true, undefined, undefined, true);
	await mkdir(folder);
	await writeFile(path, '一\n二\n三');
	const before = await create();
	assert.equal(before.canRead(path), true);
	assert.deepEqual(before.readLines?.(path), [2, 3]);
	assert.equal(before.canRead(join(folder, '未建.md')), true);

	await rename(folder, join(cwd, '原目录'));
	await writeFile(join(outside, '正文.md'), '库外');
	await symlink(outside, folder, 'dir');
	const after = await create();
	for (const base of [folder, outside]) {
		for (const name of ['正文.md', '未建.md']) {
			assert.equal(after.canRead(join(base, name)), false);
			assert.equal(after.readLines?.(join(base, name)), undefined);
		}
	}
});

void test('独立工作区按实际笔记库位置保护插件数据，明确引用不扩大可读范围', async t => {
	const { cwd, outside, context } = await fileToolsFixture(t);
	const privateFile = join(scribeDataPaths(cwd).root, '内部.md');
	const normal = join(outside, '正文.md');
	const policy = await createPermissionPolicy(outside, context.app.vault.configDir,
		[{ path: privateFile }, { path: '正文.md' }], undefined, 'ask', true, undefined, undefined, true, cwd);
	assert.equal(policy.canRead(privateFile), false);
	assert.equal(policy.canWrite(privateFile), false);
	assert.equal(policy.canRead(normal), true);
	assert.equal(policy.canWrite(normal), false);
});

void test('重复引用经过多次查询后，行范围仍按顺序选取，整篇授权不受先后影响', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const path = join(cwd, '范围.md');
	await writeFile(path, '一\n二\n三\n四');
	const one = { path: '范围.md', lines: [1, 2] as [number, number] };
	const later = { path: './范围.md', lines: [3, 4] as [number, number] };
	const full = { path: '范围.md' };
	for (const refs of [[one, later], [later, one], [one, full, later], [full, one], [later, one, full]]) {
		const all = refs.includes(full);
		for (const strict of [false, true]) {
			const policy = await createPermissionPolicy(cwd, context.app.vault.configDir, refs, undefined, 'ask', true, undefined, undefined, strict);
			for (let i = 0; i < 12; i++) {
				assert.equal(policy.canRead(path), true);
				assert.equal(policy.canWrite(path), all && !strict);
				assert.deepEqual(policy.readLines?.(path), all ? undefined : refs[0] === one ? one.lines : later.lines);
			}
		}
	}
});


void test('库内路径须对齐完整目录名，路径折返、目标不存在和同名前缀的相邻目录不会扩大授权', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const root = join(cwd, '资料');
	const sibling = root + '集';
	await mkdir(root);
	await mkdir(sibling);
	const inside = join(root, '稿.md');
	const outside = join(sibling, '稿.md');
	await writeFile(inside, '库内');
	await writeFile(outside, '相邻目录');
	const refs = [
		{ path: '子目录/../稿.md', lines: [1, 1] as [number, number] },
		{ path: '../资料集/稿.md' }, { path: '../资料集/未建.md' }, { path: './未建.md' },
	];
	const policy = await createPermissionPolicy(root, context.app.vault.configDir, refs, undefined, 'ask', true, undefined, undefined, true);
	assert.equal(policy.canRead(inside), true);
	assert.deepEqual(policy.readLines?.(inside), [1, 1]);
	assert.equal(policy.canRead(join(root, '未建.md')), true);
	assert.equal(policy.canRead(outside), false);
	assert.equal(policy.canRead(join(sibling, '未建.md')), false);
});


void test('目录授权在反复查询时区分目录边界，并按平台规则处理重复分隔符及上级目录', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const base = join(cwd, '组甲');
	await mkdir(base);
	const refs = [{ path: '组甲', kind: 'folder' as const }];
	const policy = await createPermissionPolicy(cwd, context.app.vault.configDir, refs, undefined, 'ask', true, undefined, undefined, true);
	for (const [path, within] of [
		[base, true], [base + '/', true], [base + '/..后缀', true], [base + '//子目录/./稿.md', true],
		[base + '/子目录/../稿.md', true], [base + '/../../文.md', false], [base + '乙/稿.md', false],
		[base + '/../组甲/稿.md', true], [base + '/../组甲乙/稿.md', false], [base + '/./../', false],
	] as const) {
		assert.equal(policy.canRead(path), within, path);
		assert.equal(policy.canWrite(path), false, path);
	}
});

void test('当前会话的视图目录改为库内链接后仍允许真实目录，其他私有文件仍受保护', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const base = join(scribeDataPaths(cwd).conversations, 'test');
	const view = join(base, 'views');
	const target = join(base, '内容');
	const create = () => createPermissionPolicy(cwd, context.app.vault.configDir, [], undefined, 'ask', true, undefined, view, false, cwd);
	const check = async (linked: boolean) => {
		const policy = await create();
		for (const [directory, allowed] of [[view, true], [target, linked], [base, false]] as const) {
			const path = join(directory, 'chart.html');
			assert.equal(policy.canRead(path), allowed);
			assert.equal(policy.canWrite(path), allowed);
		}
	};
	await mkdir(target, { recursive: true });
	await check(false);
	await symlink(target, view, 'dir');
	await check(true);
	await rm(view);
	await mkdir(view);
	await check(false);
});

void test('同一路径的重复引用、目录授权及符号链接仍按原始引用次序核定行号', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const file = join(cwd, 'target.md');
	await writeFile(file, '甲\n乙\n丙');
	await symlink(file, join(cwd, 'alias.md'));
	const refs = [{ path: 'alias.md', lines: [2, 2] as [number, number] }, { path: 'target.md', lines: [3, 3] as [number, number] }];
	const policy = await createPermissionPolicy(cwd, context.app.vault.configDir, refs);
	assert.deepEqual(policy.readLines?.(cwd + '/sub/../target.md'), [2, 2]);
	assert.deepEqual(policy.readLines?.(join(cwd, 'alias.md')), [2, 2]);
	assert.equal(policy.canWrite(file), false);
	const folder = await createPermissionPolicy(cwd, context.app.vault.configDir, [...refs, { path: '.', kind: 'folder' }]);
	assert.equal(folder.readLines?.(file), undefined);
	assert.equal(folder.canWrite(file), true);
});

void test('隔离脚本按本次权限提供批量读取与分页，动态访问不受影响，下一次不继承', async () => {
	const code = `
		const previous = typeof globalThis.seen;
		globalThis.seen = true;
		const batch = tools[['Read', 'Many'].join('')];
		const pages = tools[['Search', 'Pages'].join('')];
		const results = [];
		if (pages) {
			for await (const page of pages({query: '正文'})) results.push(...page.paths);
		}
		if (batch) results.push(...(await batch(['甲.md'])).map(x => x.text));
		return [previous, Object.isFrozen(tools), Object.keys(tools), results];
	`;
	const run = (names: string[]) => runReadProgram(code, names, async calls => calls.map(({ name, args }) => {
		assert.ok(names.includes(name));
		if (name === 'Read') {
			assert.deepEqual(args, { file_path: '甲.md' });
			return { ok: true, text: '已读' };
		}
		assert.equal(name, 'SearchPages');
		if ((args as { offset: number }).offset === 0) return { ok: true, paths: ['一'], nextOffset: 3 };
		assert.deepEqual(args, { query: '正文', offset: 3 });
		return { ok: true, paths: ['二'] };
	}), new AbortController().signal, 2);
	assert.deepEqual(await run(['Read', 'SearchPages']), {
		output: ['undefined', true, ['Read', 'SearchPages', 'ReadMany'], ['一', '二', '已读']], calls: 3,
	});
	assert.deepEqual(await run(['Read']), { output: ['undefined', true, ['Read', 'ReadMany'], ['已读']], calls: 1 });
	assert.deepEqual(await run(['SearchPages']), { output: ['undefined', true, ['SearchPages'], ['一', '二']], calls: 2 });
	assert.deepEqual(await run([]), { output: ['undefined', true, [], []], calls: 0 });
});

void test('程序化查询只交付筛选结果和实际读到的行，且沿用文件授权', async (t) => {
	const { cwd, outside, context } = await fileToolsFixture(t);
	await writeFile(join(cwd, 'note.md'), '# 资料\n命中 42 件\n未授权行');
	await writeFile(join(outside, 'private.md'), '库外原文');
	const refs = [{ path: 'note.md', lines: [2, 2] as [number, number] }];
	context.task.request.refs = refs;
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, refs, () => true, 'auto-review');
	context.approve = () => assert.fail('脚本不得请求新的库外读取审批');
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'ptc', name: 'run_code', input: { code } }, context);
	const result = await run(`
		const [note, forbidden, remote] = await Promise.all([
			tools.Read({ file_path: 'note.md' }),
			tools.Read({ file_path: ${JSON.stringify(join(outside, 'private.md'))} }),
			tools.Read({ file_path: 'https://example.com/image.png' }),
		]);
		return {
			result: [note.content.includes('42'), note.content.includes('未授权行'), forbidden.ok, remote.ok,
				typeof process, typeof fetch, typeof tools.Bash],
			citations: [{ source: note.source, line: 2 }],
		};
	`);
	assert.equal(result.isError, false, result.content);
	assert.deepEqual(JSON.parse(result.content), {
		result: [true, false, false, false, 'undefined', 'undefined', 'undefined'],
		citations: [{ path: 'note.md', line: 2, quote: '命中 42 件' }],
		toolCalls: 3,
		incomplete: { failed: 2, gaps: 0, pending: [],
			guidance: 'Failed, truncated or unread pages. Check them before drawing exhaustive conclusions. Continue with offset=nextOffset.' },
		evidence: 'PTC-1',
	});
	assert.equal(context.readFiles.size, 0);
	assert.equal((await run('return { result: 1, citations: [{ source: 1, line: 2 }] };')).isError, true);
	assert.match((await run('({ result: 1, citations: [] });')).content, /No return value/u);
	assert.match((await run('return "a".repeat(12001);')).content, /output exceeds 12 KB/u);
	assert.match((await run('while (true) {}')).content, /execution limit/u);
	await writeFile(join(cwd, 'full.md'), Array.from({ length: 4 }, (_, i) => `第 ${i + 1} 条独立原文，此处只是程序化读取中间结果。`).join('\n'));
	const unfiltered = await run("const read = await tools.Read({file_path:'full.md'}); return read.lines;");
	assert.equal(unfiltered.isError, true);
	assert.match(unfiltered.content, /Filter and aggregate within one script/u);
	context.permissions = { ...context.permissions, canCallTool: tool => tool.name !== 'Read' };
	const denied = await run('return { result: Object.keys(tools), citations: [] };');
	assert.equal(denied.isError, false, denied.content);
	assert.doesNotMatch(denied.content, /"Read"/u);
});

void test('实际交付的原文行独立于阅读提示，截断行无权引用，整页用正确偏移续读', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'lines', name: 'run_code', input: { code } }, context);
	const content = '第一行\u2028原句\t附注';
	await writeFile(join(cwd, '行号.md'), content + '\nLine 1 is too long，内容已截断。\n还有未显示的内容，可用 offset=9 继续读取。');
	const normal = await run('const r=await tools.Read({file_path:"行号.md"}); return {result:r.lines.length,citations:[{source:r.source,line:1}]};');
	assert.equal(normal.isError, false, normal.content);
	const note = JSON.parse(normal.content) as { result: number; incomplete?: unknown; citations: unknown[] };
	assert.equal(note.result, 3);
	assert.equal(note.incomplete, undefined);
	assert.deepEqual(note.citations, [{ path: '行号.md', line: 1, quote: content }]);
	await writeFile(join(cwd, '超长.md'), 'a'.repeat(110_000) + '\n完整行');
	const huge = 'const r=await tools.Read({file_path:"超长.md"});';
	const clipped = await run(huge + 'return [r.partial,r.nextOffset,r.lines.length];');
	assert.match(clipped.content, /"result":\[true,2,0\].*"incomplete"/u);
	assert.equal((await run(huge + 'return {result:1,citations:[{source:r.source,line:1}]};')).isError, true);
	await writeFile(join(cwd, '分页.md'), 'a'.repeat(52_000) + '\n' + 'b'.repeat(52_000) + '\n末行');
	const first = 'const r=await tools.Read({file_path:"分页.md"});';
	assert.match((await run(first + 'return r.lines.length;')).content, /"incomplete".*"nextOffset":2/u);
	const second = await run(first + 'const p=await tools.Read({file_path:"分页.md",offset:r.nextOffset}); return r.lines.length+p.lines.length;');
	assert.equal(second.isError, false, second.content);
	assert.match(second.content, /"result":3/u);
	assert.doesNotMatch(second.content, /"incomplete"/u);
});

void test('同一 Markdown 新建预览仅在笔记库工作区携带恢复标记', async (t) => {
	const { cwd, context, prepare } = await fileToolsFixture(t);
	const project = join(cwd, 'Project');
	await mkdir(project);
	const input = { file_path: join(project, 'draft.md'), content: '草稿' };
	context.permissions.executionMode = 'ask';
	context.vaultRoot = cwd;
	context.task.request.workspace = { mode: 'vault', path: cwd };
	const note = await prepare('Write', input);
	assert.ok(note.approval);
	assert.equal(note.approval.fileCreate, true);

	context.cwd = project;
	context.task.request.workspace = { mode: 'directory', path: project };
	const file = await prepare('Write', input);
	assert.ok(file.approval);
	assert.equal(file.approval.fileCreate, undefined);
});

void test('自动审核收到当前引用的单条批注和实际改动，并在发送前复核批注', async t => {
	const { directory, cwd, context, run, prepare } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'auto-review');
	const path = 'note.md', quote = '阶段目标待确认。', body = '将这里的阶段目标改为“周五提交复盘”。';
	const doc = ['## 乙组', quote, '## 丙组', quote, '无关的存档正文'].join('\n');
	await writeFile(join(cwd, path), doc);
	const service = createAnnotations(context.app, normalizeSettings(null), join(directory, 'annotations.json'));
	t.after(() => service.dispose());
	await service.load();
	const from = doc.lastIndexOf(quote), to = from + quote.length;
	const comment = service.create({ path, kind: 'comment', from, to, quote, original: quote, plain: quote, body, ...contextOf(doc, from, to) });
	service.create({ ...comment, kind: 'remark', body: '无关的私人备注' });
	context.prepareAnnotationEdit = (...args) => service.prepareEdit(...args);
	context.checkUnboundAnnotationEdit = (...args) => service.checkUnboundEdit(...args);
	context.task.request.instruction = '只落实所附笔记中的待处理评论。';
	context.task.request.refs = [{ path }];
	await run('Read', { file_path: path });
	const shared = (await service.block(path, doc))!;
	const key = /"annotation_key":"([^"]+)"/u.exec(shared)![1]!;
	const edit = { file_path: path, old_string: quote, new_string: '周五提交复盘。', annotation_key: key };
	// 原句唯一时普通替换本可成功。遗漏标识须在进入自动审核前提示，显式独立编辑仍然可用。
	const heading = '## 丙组', start = doc.indexOf(heading), end = start + heading.length;
	service.create({ path, kind: 'comment', from: start, to: end, quote: heading, plain: heading, original: heading,
		body: '无关的标题评论', ...contextOf(doc, start, end) });
	const independent = { file_path: path, old_string: heading, new_string: '## 第三组' };
	await assert.rejects(prepare('Edit', independent), /annotation_key/u);
	const explicit = await prepare('Edit', { ...independent, annotation_key: null });
	assert.equal(explicit.approval?.annotationReview, undefined);
	const prepared = await prepare('Edit', edit);
	const sent: string[] = [];
	const reviewer: Pick<ModelService, 'send'> = { async send(request) {
		await request.beforeSend?.('https://model.example');
		sent.push(request.messages[0]!.content);
		return { content: 'APPROVE', toolCalls: [], stopReason: 'end' } as unknown as ModelResponse;
	} };
	const review = (approval: ToolApproval) => reviewToolApproval(reviewer, { providerId: 'p', model: 'm' }, context.task.request, approval, context.signal);
	await review(prepared.approval!);
	const payload = JSON.parse(sent[0]!) as { instruction: string; operation: { annotation: object; replacement: string; changes: unknown; reason: string } };
	assert.equal(payload.instruction, context.task.request.instruction);
	assert.deepEqual(payload.operation.annotation, { id: comment.id, kind: 'comment', body, quote, lines: [4, 4], column: 1, headings: ['丙组'] });
	assert.match(payload.operation.reason, /丙组 · line 4/u);
	assert.equal(payload.operation.replacement, edit.new_string);
	assert.match(JSON.stringify(payload.operation.changes), /周五提交复盘/u);
	assert.doesNotMatch(sent[0]!, /无关的存档正文|无关的私人备注|无关的标题评论|乙组/u);
	service.save(comment, '这条评论已经改过');
	await assert.rejects(review(prepared.approval!), /stopped|changed/u);
	assert.equal(sent.length, 1);
	assert.equal(await readFile(join(cwd, path), 'utf8'), doc);
	const ordinary = await prepare('Edit', { file_path: path, old_string: '## 乙组', new_string: '## 第二组' });
	await review(ordinary.approval!);
	const plain = JSON.parse(sent[1]!) as { operation: { annotation?: unknown } };
	assert.equal(plain.operation.annotation, undefined);
});

void test('ask mode reads external paths directly and backs up an external edit only after approval', async (t) => {
	const { cwd, outside, context } = await fileToolsFixture(t);
	const file = join(outside, 'draft.txt');
	const original = 'private opening\r\nprivate closing\r\n';
	await writeFile(file, original);
	const executor = createToolExecutor(createToolRegistry([readTools, searchTools, writeTools, backupTools]));
	const execute = (name: string, input: Record<string, string>) => executor.execute({ id: name, name, input }, context);
	const asked: ToolApproval[] = [];
	let allowed = false;
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'ask');
	context.approve = (request) => { asked.push(request); return Promise.resolve(allowed); };

	assert.match((await execute('Read', { file_path: file })).content, /private opening/u);
	assert.match((await execute('Grep', { path: outside, pattern: 'private' })).content, /draft\.txt/u);
	assert.equal(asked.length, 0);
	assert.equal((await execute('Write', { file_path: 'new.md', content: 'local' })).isError, true);
	await assert.rejects(readFile(join(cwd, 'new.md')), { code: 'ENOENT' });
	assert.equal(asked.at(-1)?.target, 'new.md');
	const edit = (replacement: string) => execute('Edit', { file_path: file, old_string: 'private opening', new_string: replacement });
	assert.equal((await edit('denied')).isError, true);
	assert.equal(asked.at(-1)?.target, file);
	assert.equal(await readFile(file, 'utf8'), original);
	await assert.rejects(fs.readdir(join(scribeDataPaths(cwd).conversations, 'test', 'backups')), { code: 'ENOENT' });
	assert.equal((await execute('BackupFile', { file_path: file })).isError, true);
	allowed = true;
	const approved = await edit('approved');
	assert.equal(approved.isError, false);
	const backup = /Backed up the original before (?:modification|deletion) to (.+)\./u.exec(approved.content)?.[1];
	assert.ok(backup, approved.content);
	assert.deepEqual(await readFile(join(cwd, backup)), Buffer.from(original));
	assert.match(await readFile(file, 'utf8'), /^approved/u);
});

void test('file tools block a link across the vault boundary and recheck a permitted link before using it', async (t) => {
	if (process.platform === 'win32') return t.skip();
	const { cwd, outside, context, prepare } = await fileToolsFixture(t);
	const file = join(outside, 'first.txt');
	const other = join(outside, 'other.txt');
	const alias = join(cwd, 'link.txt');
	await Promise.all([writeFile(file, 'first'), writeFile(other, 'other')]);
	await symlink(file, alias);
	for (const mode of ['ask', 'auto-review'] as const) {
		context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, mode);
		await assert.rejects(prepare('Read', { file_path: alias }), /Links cannot cross/u);
		await assert.rejects(prepare('Write', { file_path: alias, content: 'bad' }), /Links cannot cross/u);
	}
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const read = await prepare('Read', { file_path: alias });
	await rm(alias);
	await symlink(other, alias);
	await assert.rejects(async () => read.run(), /location or state changed/u);
	assert.equal(context.readFiles.has(other), false);
});

void test('full access backs up private and external changes and deletion within the same operation', async (t) => {
	const { cwd, outside, context, prepare, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const privateFile = join(cwd, '.scribe-ai', 'state.json');
	const configFile = join(cwd, context.app.vault.configDir, 'plugin.json');
	const external = join(outside, 'app.db');
	await Promise.all([mkdir(dirname(privateFile)), mkdir(dirname(configFile))]);
	await Promise.all([writeFile(privateFile, 'before\nkeep\n'), writeFile(configFile, 'config before'), writeFile(external, Buffer.alloc(180_000, 255))]);
	assert.equal((await prepare('Write', { file_path: 'AGENTS.md', content: 'new rule' })).approval?.humanRequired, true);
	assert.equal((await prepare('Write', { file_path: join(outside, 'new.txt'), content: 'new' })).approval, undefined);
	for (const file_path of [privateFile, configFile]) {
		const edit = () => prepare('Edit', { file_path, old_string: 'before', new_string: 'after' });
		await assert.rejects(edit(), /Use Read/u);
		assert.match(await run('Read', { file_path }), /before/u);
		const before = await readFile(file_path, 'utf8');
		assert.equal((await edit()).approval, undefined);
		// 受保护位置在同一次操作里自动留存当前字节，不再要求先调备份工具。
		const edited = await run('Edit', { file_path, old_string: 'before', new_string: 'after' });
		const backup = /Backed up the original before (?:modification|deletion) to (.+)\./u.exec(edited)?.[1];
		assert.ok(backup, edited);
		assert.match(backup, /^\.scribe-ai\/conversations\/test\/backups\/test\//u);
		assert.equal(await readFile(join(cwd, backup), 'utf8'), before);
		assert.match(await readFile(file_path, 'utf8'), /after/u);
		const removed = await run('DeleteFile', { file_path });
		assert.match(removed, /Backed up the original/u);
		await assert.rejects(readFile(file_path), { code: 'ENOENT' });
	}
	// 备份工具本身仍可用，返回的路径供恢复使用。
	const bytes = await readFile(external);
	const record = JSON.parse(await run('BackupFile', { file_path: external })) as { backup: string };
	assert.deepEqual(await readFile(join(cwd, record.backup)), bytes);
	if (process.platform !== 'win32') {
		const hardlink = join(outside, 'app-copy.db');
		await link(external, hardlink);
		await assert.rejects(run('DeleteFile', { file_path: external }), /Multiple hard links/u);
		await rm(hardlink);
	}
	const removedExternal = await run('DeleteFile', { file_path: external });
	const externalBackup = /Backed up the original before (?:modification|deletion) to (.+)\./u.exec(removedExternal)?.[1];
	assert.ok(externalBackup, removedExternal);
	assert.deepEqual(await readFile(join(cwd, externalBackup)), bytes);
	await assert.rejects(readFile(external), { code: 'ENOENT' });

	if (process.platform !== 'win32') {
		const backups = join(scribeDataPaths(cwd).conversations, context.task.request.conversationId, 'backups');
		await rename(backups, backups + '-saved');
		await symlink(outside, backups);
		await writeFile(external, bytes);
		await assert.rejects(run('BackupFile', { file_path: external }), /数据目录无效/u);
		// 自动备份失败时不得继续删除。
		await assert.rejects(run('DeleteFile', { file_path: external }), /数据目录无效/u);
		assert.deepEqual(await readFile(external), bytes);
	}
});

void test('normal tools hide plugin data and only open explicit cached outputs for the current chat', async (testContext) => {
	const { cwd, context, run, prepare } = await fileToolsFixture(testContext);
	const paths = scribeDataPaths(cwd);
	const own = join(paths.cache, context.task.request.conversationId, 'root', 'scribe-ai-tools-Ab12Cd', 'result.txt');
	const child = join(paths.cache, context.task.request.conversationId, 'child', 'scribe-ai-shell-Ab12Cd', 'stdout.log');
	const other = join(paths.cache, 'other', 'root', 'scribe-ai-tools-Ab12Cd', 'result.txt');
	const skill = join(paths.skills, 'writing', 'SKILL.md');
	const migration = join(paths.migration, 'staged.json');
	const conversation = join(paths.conversations, 'test.jsonl');
	for (const file of [own, child, other, skill, migration, conversation, paths.settings, paths.state]) {
		await mkdir(dirname(file), { recursive: true });
		await writeFile(file, 'sample output');
	}
	const references = [{ path: paths.root, kind: 'folder' } as const];
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, references, () => true, 'ask');
	for (const file of [paths.settings, paths.state, conversation, migration, other, join(own, '..')]) {
		await assert.rejects(run('Read', { file_path: file }), /outside the materials/u);
		await assert.rejects(prepare('Write', { file_path: file, content: 'new' }), /outside the materials/u);
	}
	assert.match(await run('Read', { file_path: skill }), /sample output/u);
	assert.match(await run('Read', { file_path: own }), /sample output/u);
	assert.match(await run('Read', { file_path: child }), /sample output/u);
	context.subagentId = 'child';
	assert.match(await run('Read', { file_path: child }), /sample output/u);
	await assert.rejects(run('Read', { file_path: own }), /outside the materials/u);
	if (process.platform !== 'win32') {
		const alias = join(cwd, 'history.jsonl');
		await symlink(conversation, alias);
		await assert.rejects(run('Read', { file_path: alias }), /outside the materials/u);
	}
	const executor = createToolExecutor(createToolRegistry([searchTools]));
	const search = (name: string, input: Record<string, string>) => executor.execute({ id: name, name, input }, context);
	const global = await search('Grep', { pattern: 'sample output' });
	assert.match(global.content, /SKILL\.md/u);
	assert.doesNotMatch(global.content, /result\.txt|stdout\.log|settings\.json|state\.json|\.jsonl|staged\.json/u);
	assert.match((await search('Grep', { path: child, pattern: 'sample output' })).content, /stdout\.log/u);
	assert.equal((await search('Grep', { path: paths.cache, pattern: 'sample output' })).isError, true);
});

void test('后台命令的大输出可在所属聊天中分页读取和搜索，普通笔记保留原大小限制', async (t) => {
	const { cwd, context, run } = await fileToolsFixture(t);
	const conversationId = context.task.request.conversationId;
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'ask');
	const ring = new JobOutputRing({ cacheDirectory: scribeDataPaths(cwd).cache, conversationId });
	t.after(() => ring.dispose());
	const longLine = 'X'.repeat(2 * 1024 * 1024 + 1);
	const body = 'a'.repeat(65_535) + '\r\n' + longLine + '\n末尾的汇总\n';
	ring.appendText('stdout', body);
	ring.end();
	const [path] = ring.paths();
	assert.ok(path);
	const page = await run('Read', { file_path: path, offset: 2 });
	assert.ok(page.length <= 100_000);
	assert.match(page, /Line 2 is too long/u);
	assert.match(page, /offset=3/u);
	assert.match(await run('Read', { file_path: path, offset: 3, limit: 1 }), /3\t末尾的汇总/u);
	const grep = createToolExecutor(createToolRegistry([searchTools]));
	const search = await grep.execute({ id: 'summary', name: 'Grep', input: { pattern: '汇总', path, output_mode: 'content' } }, context);
	assert.match(search.content, /stdout\.log:3:末尾的汇总/u);
	assert.match(search.content, /Skipped 1 overlong lines/u);
	assert.equal(context.readFiles.has(path), false);
	context.task.request.conversationId = 'another';
	await assert.rejects(run('Read', { file_path: path }), /outside the materials/u);
	await writeFile(join(cwd, 'large.md'), body);
	await assert.rejects(run('Read', { file_path: 'large.md' }), /2 MB/u);
});

void test('File tools read and write vault files and authorized external files', async (testContext) => {
	const { directory, cwd, outside, usedVaultApi, context, prepare, run } = await fileToolsFixture(testContext);
	const note = join(cwd, 'note.md');
	const external = join(outside, 'draft.txt');
	const denied = join(directory, 'private.txt');
	await Promise.all([
		writeFile(note, 'before\r\nUnicode 😀\r\nafter\r\n'),
		writeFile(external, 'old old'),
		writeFile(denied, 'private'),
	]);
	context.task.request.refs = [{ path: 'note.md', lines: [2, 2] }];
	const excerpt = await run('Read', { file_path: 'note.md' });
	assert.match(excerpt, /2\tUnicode 😀$/);
	assert.doesNotMatch(excerpt, /before|after/);
	await writeFile(join(cwd, 'old-format.md'), 'one\rtwo\rthree\r');
	assert.match(await run('Read', { file_path: 'old-format.md', offset: 2, limit: 1 }), /2\ttwo$/u);
	await assert.rejects(prepare('Write', { file_path: 'note.md', content: 'test' }), /Only some lines/);
	context.task.request.refs = [];
	await assert.rejects(run('Read', { file_path: denied }), /outside the materials/);
	if (process.platform !== 'win32') {
		await symlink(denied, join(cwd, 'link.md'));
		await assert.rejects(run('Read', { file_path: 'link.md' }), /outside the materials/);
	}
	await run('Read', { file_path: 'note.md', offset: 2, limit: 2 });
	const replacement = await prepare('Edit', { file_path: 'note.md', old_string: 'Unicode 😀\nafter', new_string: 'music $&' });
	assert.equal(replacement.approval?.after, 'before\r\nmusic $&\r\n');
	const result = await replacement.run();
	assert.ok(typeof result !== 'string' && 'noteChange' in result);
	assert.deepEqual(result.noteChange, { path: 'note.md', before: 'before\r\nUnicode 😀\r\nafter\r\n', after: 'before\r\nmusic $&\r\n' });
	assert.equal(await readFile(note, 'utf8'), 'before\r\nmusic $&\r\n');
	await run('Write', { file_path: 'new.md', content: '' });
	assert.equal(await readFile(join(cwd, 'new.md'), 'utf8'), '');
	assert.deepEqual([...usedVaultApi], ['readBinary', 'process', 'create']);
	await assert.rejects(prepare('Write', { file_path: external, content: 'new' }), /Use Read/);
	await run('Read', { file_path: external });
	await assert.rejects(prepare('Edit', { file_path: external, old_string: 'old', new_string: 'new' }), /Multiple matches/);
	const approved = await prepare('Edit', { file_path: external, old_string: 'old', new_string: 'new', replace_all: true });
	await writeFile(external, 'changed since approval');
	await assert.rejects(async () => approved.run(), /changed/);
	assert.equal(await readFile(external, 'utf8'), 'changed since approval');
	await run('Read', { file_path: external });
	await run('Write', { file_path: external, content: 'confirmed replacement' });
	assert.equal(await readFile(external, 'utf8'), 'confirmed replacement');
});

void test('edited approvals recheck the file version and apply the same text limits before writing', async t => {
	const { cwd, run, context } = await fileToolsFixture(t);
	const file = join(cwd, 'note.md');
	await writeFile(file, 'old');
	await run('Read', { file_path: file });
	const executor = createToolExecutor(createToolRegistry([writeTools]));
	const edit = () => executor.execute({ id: 'edit', name: 'Edit', input: { file_path: file, old_string: 'old', new_string: 'proposed' } }, context);
	context.approve = async () => ({ allow: true, editedContent: 'bad\0text' });
	assert.match((await edit()).content, /Binary/u);
	assert.equal(await readFile(file, 'utf8'), 'old');
	context.approve = async () => {
		await writeFile(file, 'changed while waiting');
		return { allow: true, editedContent: 'edited' };
	};
	const conflict = await edit();
	assert.equal(conflict.isError, true);
	assert.match(conflict.content, /changed/u);
	assert.equal(await readFile(file, 'utf8'), 'changed while waiting');
});

void test('concurrent external edits cannot both replace the same approved file', { timeout: 5_000 }, async (testContext) => {
	const { outside, prepare, run } = await fileToolsFixture(testContext);
	const shared = join(outside, 'shared.txt');
	const independent = join(outside, 'independent.txt');
	await Promise.all([writeFile(shared, 'old'), writeFile(independent, 'old')]);
	await Promise.all([run('Read', { file_path: shared }), run('Read', { file_path: independent })]);
	const edit = (path: string, replacement: string) => prepare('Edit', { file_path: path, old_string: 'old', new_string: replacement });
	const [first, conflicting, other] = await Promise.all([edit(shared, 'first'), edit(shared, 'second'), edit(independent, 'other')]);
	let reachedRename = () => {};
	let releaseRename = () => {};
	const ready = new Promise<void>((resolve) => { reachedRename = resolve; });
	const waiting = new Promise<void>((resolve) => { releaseRename = resolve; });
	const rename = fs.rename;
	let hold = true;
	const mock = testContext.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
		if (hold && args[1] === shared) {
			hold = false;
			reachedRename();
			await waiting;
		}
		return rename(...args);
	});
	syncBuiltinESMExports();
	const writing = Promise.resolve(first.run());
	try {
		await Promise.race([ready, writing]);
		await assert.rejects(async () => conflicting.run(), /is modifying/);
		await other.run();
		assert.equal(await readFile(independent, 'utf8'), 'other');
		assert.equal(await readFile(shared, 'utf8'), 'old');
	} finally {
		releaseRename();
		mock.mock.restore();
		syncBuiltinESMExports();
		await writing;
	}
	assert.equal(await readFile(shared, 'utf8'), 'first');
});

void test('Read bounds oversized results and gives a continuation line', async (testContext) => {
	const { outside, prepare, run } = await fileToolsFixture(testContext);
	const path = join(outside, 'long.txt');
	await writeFile(path, 'x'.repeat(102_000) + '\nsecond line\n');
	const result = await run('Read', { file_path: path });
	assert.ok(result.length <= 100_000);
	assert.match(result, /Line 1 is too long/);
	assert.match(result, /offset=2/);
	assert.match(await run('Read', { file_path: path, offset: 2 }), /2\tsecond line$/);
	await assert.rejects(prepare('Write', { file_path: path, content: 'replacement' }), /read the entire same version/);
});

void test('NotebookEdit updates cells while retaining notebook metadata', async (testContext) => {
	const { outside, run } = await fileToolsFixture(testContext);
	const path = join(outside, 'notebook.ipynb');
	const code = { id: 'old', cell_type: 'code', source: ['x=1'], metadata: { retain: true }, execution_count: 7, outputs: [{}] };
	const notebook = { nbformat: 4, nbformat_minor: 5, metadata: { lang: 'test' }, cells: [code] };
	await writeFile(path, JSON.stringify(notebook));
	await run('Read', { file_path: path });
	await run('NotebookEdit', { notebook_path: path, cell_id: 'old', new_source: 'x=5\ny=10' });
	let result = JSON.parse(await readFile(path, 'utf8')) as typeof notebook;
	assert.deepEqual(result, { ...notebook, cells: [{ ...code, source: ['x=5\n', 'y=10'], execution_count: null, outputs: [] }] });
	await run('NotebookEdit', { notebook_path: path, cell_id: 'old', edit_mode: 'insert', new_source: 'new', cell_type: 'markdown' });
	result = JSON.parse(await readFile(path, 'utf8')) as typeof notebook;
	const added = result.cells[1];
	assert.ok(added && /^[0-9a-f-]+$/.test(added.id));
	await run('NotebookEdit', { notebook_path: path, cell_id: 'old', edit_mode: 'delete' });
	result = JSON.parse(await readFile(path, 'utf8')) as typeof notebook;
	assert.deepEqual(result.cells, [added]);
});

void test('恢复已写入但随后变更日志失败时，回退记录保留实际完成结果', async (t) => {
	const { cwd, context, prepare, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const target = join(cwd, 'recover.txt');
	await writeFile(target, '备份时的内容');
	const { backup } = JSON.parse(await run('BackupFile', { file_path: target })) as { backup: string };
	await writeFile(target, '准备恢复时的内容');
	const outcomes: string[] = [];
	context.recordRollback = async ({ result }) => { outcomes.push(result); };
	context.recordFileChange = async () => { throw new Error('审计写入故障'); };
	const prepared = await prepare('RestoreFile', { file_path: target, backup_path: backup });
	await assert.rejects(async () => prepared.run(), /File operation executed.*do not repeat/u);
	assert.equal(await readFile(target, 'utf8'), '备份时的内容');
	assert.deepEqual(outcomes, ['restored']);
});

void test('批量统计回执不把单页算成全量，正确续页后去除缺口，出处交叉核验且去重', async (t) => {
	const { cwd, context } = await fileToolsFixture(t);
	for (let i = 0; i < 6; i++) await writeFile(join(cwd, 'part-' + i + '.md'), '原文' + i);
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'batch', name: 'run_code', input: { code } }, context);
	const partial = await run('const p=await tools.Glob({pattern:"part-*.md",limit:2}); return p.paths.length;');
	const gap = JSON.parse(partial.content) as { result: number; incomplete: { pending: object[] } };
	assert.equal(gap.result, 2);
	assert.deepEqual(gap.incomplete.pending, [{ tool: 'Glob', step: 1, nextOffset: 2 }]);
	const all = await run([
		'const rows = []; let offset=0; do {',
		'const page = await tools.Glob({pattern:"part-*.md", offset,limit:2});',
		'rows.push(...await tools.ReadMany(page)); offset=page.nextOffset;',
		'} while(offset);',
		'const {source,path,lines}=rows[0]; const {line,text}=lines[0];',
		'return {result:rows.length,citations:[{path,line},{source,path,line,text},{source,line}]};',
	].join('\n'));
	assert.equal(all.isError, false, all.content);
	const summary = JSON.parse(all.content) as { result: number; incomplete?: unknown; citations: unknown[] };
	assert.equal(summary.result, 6);
	assert.equal(summary.incomplete, undefined);
	assert.equal(summary.citations.length, 1);
	const read = 'const {source}=await tools.Read({file_path:"part-0.md"});';
	for (const extra of ['path:"part-1.md"', 'text:"改写"', 'quote:"截断"', 'path:null']) {
		assert.equal((await run(read + 'return {result:1,citations:[{source,line:1,' + extra + '}]};')).isError, true);
	}
});

void test('搜索一次即可引用精确原文，来源与普通读取分离，分页、复核、换版与行限制独立生效', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const execute = (input: unknown) => executor.execute({ id: 'matches', name: 'run_code', input }, context);
	const path = join(cwd, 'a.md');
	await writeFile(path, '未交付的命中行\r\n命中: 甲\r未命中行\n命中: 乙\n');
	await writeFile(join(cwd, 'b.md'), '命中: 丙\n');
	context.permissions.readLines = file => file === path ? [2, 4] : undefined;
	const first = 'const p=await tools.MatchLines({pattern:"^命中:",glob:"*.md",head_limit:2});';
	const incomplete = await execute({ code: first + 'return {result:p.lines.length,citations:p.lines};' });
	assert.equal(incomplete.isError, false, incomplete.content);
	assert.equal((JSON.parse(incomplete.content) as { incomplete: { gaps: number } }).incomplete.gaps, 1);
	const full = await execute({ code: first + `
		const next=await tools.MatchLines({pattern:"^命中:",glob:"*.md",head_limit:2,offset:p.nextOffset});
		return {result:p.lines.length+next.lines.length,citations:p.lines.concat(next.lines)};` });
	assert.equal(full.isError, false, full.content);
	assert.deepEqual(JSON.parse(full.content), { result: 3, citations: [
		{ path: 'a.md', line: 2, quote: '命中: 甲' }, { path: 'a.md', line: 4, quote: '命中: 乙' }, { path: 'b.md', line: 1, quote: '命中: 丙' },
	], toolCalls: 2, evidence: 'PTC-2' });
	assert.equal(context.readFiles.size, 0);
	const verify = async () => JSON.parse((await execute({ verify: 'PTC-2' })).content) as { verified: boolean; reread?: string[] };
	assert.equal((await verify()).verified, true);
	for (const change of ['line:1', 'line:3', 'text:"改写"', 'path:"b.md"', 'source:1']) {
		const forged = await execute({ code: first + 'return {result:1,citations:[{...p.lines[0],' + change + '}]};' });
		assert.equal(forged.isError, true);
	}
	context.permissions.readLines = file => file === path ? [2, 2] : undefined;
	assert.deepEqual((await verify()).reread, ['a.md']);
	await writeFile(join(cwd, 'b.md'), '新版本\n');
	assert.deepEqual((await verify()).reread, ['a.md', 'b.md']);
	const mixed = await execute({ code: first + `
		const read=await tools.Read({file_path:'b.md'});
		return {result:read.source,citations:[p.lines[0],{source:read.source,line:1}]};` });
	assert.equal(mixed.isError, false, mixed.content);
	assert.equal((JSON.parse(mixed.content) as { result: number }).result, 2);
});

void test('按行续页必须核对先前命中和续页起点，文件或可见行变化不能误报完整', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const mark = join(cwd, 'marker.txt');
	const first = join(cwd, 'a.md'), next = join(cwd, 'b.md');
	await writeFile(mark, '继续');
	const code = `const args={pattern:"^条目",glob:"*.md",head_limit:1};
		const p=await tools.MatchLines(args);
		await tools.Read({file_path:"marker.txt"});
		const q=await tools.MatchLines({...args,offset:p.nextOffset});
		return [p,q].flatMap(page=>page.lines||[]).map(item=>item.text);`;
	for (const change of ['无关修改', '删除首项', '修改首项', '插入首项', '收窄授权', '替换续页', '撤掉续页', '可读文本变化', '切换工作区']) {
		await writeFile(first, '条目甲\n注\n');
		await writeFile(next, '条目乙\n');
		const request = { ...context.task.request };
		let changed = false;
		const receipt = await executor.execute({ id: 'check', name: 'run_code', input: { code } }, {
			...context, task: { ...context.task, request }, readFiles: new Map(), permissions: { ...context.permissions,
				readLines: file => file === first && changed && change === '收窄授权' ? [2, 2] : undefined },
			projectRules: {
				async include(file) {
					if (file === mark && !changed) {
						changed = true;
						if (change === '无关修改') await writeFile(join(cwd, 'extra.txt'), '不参与取证');
						if (change === '删除首项') await rm(first);
						if (change === '修改首项') await writeFile(first, '条目已修改\n');
						if (change === '插入首项') await writeFile(first, '条目新\n条目甲\n');
						if (change === '替换续页') await writeFile(next, '条目新乙\n');
						if (change === '撤掉续页') await rm(next);
						if (change === '可读文本变化') request.refs = [{ path: 'a.md', pastedImage: true }];
						if (change === '切换工作区') request.workspace = { mode: 'directory', path: cwd };
					}
					return false;
				},
				context: () => '', incomplete: () => false,
			},
		});
		assert.ok(changed, receipt.content);
		if (change === '无关修改') {
			assert.equal(receipt.isError, false, receipt.content);
			assert.deepEqual(JSON.parse(receipt.content), { result: ['条目甲', '条目乙'], citations: [], toolCalls: 3 });
		} else {
			assert.ok(receipt.isError, change + ' ' + receipt.content);
			assert.match(receipt.content, /changed during pagination/u);
			assert.doesNotMatch(receipt.content, /条目/u);
		}
	}
});

void test('同一文件跨越多页时只打开一次，长行、混合换行和表情的引文都按原行交付', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const read = t.mock.method(context.app.vault, 'readBinary');
	const rows = Array.from({ length: 505 }, (_, index) => '行:🧭' + index + '字'.repeat(112));
	await writeFile(join(cwd, 'note.md'), rows.map((line, index) => line + ['\r', '\n', '\r\n'][index % 3]).join(''));
	const code = `let offset=0,pages=0;
		const lines=[];
		do {
			const p=await tools.MatchLines({path:"note.md",pattern:"^行:",head_limit:0,offset});
			if(!p.ok || p.partial) throw Error("取证不全");
			pages++; lines.push(...p.lines); offset=p.nextOffset;
		} while(offset!==undefined);
		return {result:[pages,lines.length],citations:[lines[0],lines[250],lines[504]]};`;
	const result = await executor.execute({ id: 'large', name: 'run_code', input: { code } }, context);
	assert.equal(result.isError, false, result.content);
	assert.deepEqual(JSON.parse(result.content), { result: [3, rows.length],
		citations: [0, 250, 504].map(index => ({ path: 'note.md', line: index + 1, quote: rows[index] })),
		toolCalls: 3, reusedReads: 2, evidence: 'PTC-1' });
	assert.equal(read.mock.callCount(), 1);
	assert.equal(context.readFiles.size, 0);
});

void test('重新按行取证不能借用上次的页，跳页时保留最早缺口，补齐后才能声称读完', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	await writeFile(join(cwd, '批次.md'), '条目一\n条目二\n条目三\n');
	const scan = async (offsets: number[]) => {
		const code = `for(const offset of ${JSON.stringify(offsets)}) {
			const page=await tools.MatchLines({pattern:"条目",glob:"批次.md",head_limit:1,offset});
			if(!page.ok || page.lines.length!==1) throw Error("取证失败");
		} return 1;`;
		const receipt = await executor.execute({ id: 'scan', name: 'run_code', input: { code } }, context);
		assert.equal(receipt.isError, false, receipt.content);
		return (JSON.parse(receipt.content) as { incomplete?: { pending: object[] } }).incomplete?.pending;
	};
	assert.deepEqual(await scan([0, 1, 2, 0]), [{ tool: 'MatchLines', step: 4, nextOffset: 1 }]);
	assert.deepEqual(await scan([2]), [{ tool: 'MatchLines', step: 1, nextOffset: 0 }]);
	assert.equal(await scan([0, 2, 1, 2, 0, 1, 2]), undefined);
});

void test('匹配结果不把超长截断行、失败或无权读取的文件变成可引用证据', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'guard', name: 'run_code', input: { code } }, context);
	await writeFile(join(cwd, 'long.md'), '字'.repeat(32_000) + '\n');
	await writeFile(join(cwd, 'image.png'), '字');
	const reply = await run('const p=await tools.MatchLines({pattern:"字"});return [p.ok,p.partial,p.lines.length];');
	assert.equal(reply.isError, false, reply.content);
	const parsed = JSON.parse(reply.content) as { result: unknown; incomplete: { gaps: number } };
	assert.deepEqual(parsed.result, [true, true, 0]);
	assert.ok(parsed.incomplete.gaps);
	assert.equal((await run('await tools.MatchLines({pattern:"字"});return {result:1,citations:[{path:"long.md",line:1}]};')).isError, true);
	await writeFile(join(cwd, 'copy.md'), Array.from({ length: 4 }, (_, i) => '这四条较长的原文不能通过匹配结果完整复制回去 ' + i).join('\n'));
	assert.equal((await run('return (await tools.MatchLines({pattern:"较长的原文"})).lines;')).isError, true);
	for (const name of ['Grep', 'Read']) {
		context.permissions.canCallTool = tool => tool.name !== name;
		assert.equal((await run('return typeof tools.MatchLines;')).content.includes('undefined'), true);
	}
});

void test('匹配行在规则加载后复核文件与行授权，用户插话中止后续程序取证', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const path = join(cwd, 'match.md');
	const code = 'const p=await tools.MatchLines({pattern:"^命中:",glob:"*.md"});return {result:p.lines.length,citations:p.lines};';
	for (const change of ['换版', '权限变化', '读取资格变化', '插话']) {
		await writeFile(path, '标题\n命中: 在原版中的内容\n');
		const steering = new AbortController();
		let narrowed = false;
		const request = { ...context.task.request };
		const result = await executor.execute({ id: 'check', name: 'run_code', input: { code } }, {
			...context, task: { ...context.task, request }, programmaticSteering: steering.signal, permissions: { ...context.permissions,
				readLines: file => file === path && narrowed ? [1, 1] : undefined },
			projectRules: {
				async include(file) {
					if (file === path) {
						if (change === '换版') await writeFile(path, '更新后的版本');
						if (change === '读取资格变化') request.refs = [{ path: 'match.md', pastedImage: true }];
						if (change === '插话') steering.abort();
						narrowed = change === '权限变化';
					}
					return false;
				},
				context: () => '', incomplete: () => false,
			},
		});
		assert.doesNotMatch(result.content, /原版中的内容|更新后的版本/u);
		if (change === '插话') assert.ok(result.isError, result.content);
		else assert.match(result.content, /"incomplete"/u);
	}
});

void test('路径重复时仍复核当前授权，逻辑根与真实根的相对位置独立计算', async t => {
	const { context, cwd, directory, outside } = await fileToolsFixture(t);
	const file = join(cwd, 'note.md');
	await writeFile(file, '核对权限');
	const checks: string[] = [];
	const permissions = { ...context.permissions, canRead: (path: string) => { checks.push(path); return checks.length === 1; } };
	await assert.rejects(resolveToolPath({ ...context, permissions }, './note.md', 'read'), /authorized/u);
	assert.deepEqual(checks, [file, await realpath(file)]);
	assert.equal(isWithinPath(cwd, cwd), true);
	assert.equal(isWithinPath(cwd, cwd + '2'), false);
	assert.equal(isWithinPath(cwd, join(cwd, '..draft')), true);
	if (process.platform === 'win32') return;
	const alias = join(directory, 'alias');
	await symlink(cwd, alias);
	const policy = await createPermissionPolicy(alias, context.app.vault.configDir, [], () => true, 'ask');
	const linked = { ...context, cwd: alias, permissions: policy };
	const result = await resolveToolPath(linked, 'note.md', 'read');
	assert.equal(result.requestedVaultPath, 'note.md');
	assert.equal(result.vaultPath, 'note.md');
	assert.equal(result.absolutePath, await realpath(file));
	const root = await resolveToolPath(linked, '.', 'read');
	assert.equal(root.requestedVaultPath, '');
	assert.equal(root.vaultPath, '');
	await symlink(outside, join(cwd, 'external'));
	await assert.rejects(resolveToolPath(linked, 'external', 'read'), /Links cannot cross/u);
});

void test('复核回执和再次读取以规则加载后的文本资格与版本为准', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const path = join(cwd, 'note.md');
	const read = 'const p=await tools.Read({file_path:"note.md",limit:1});return p.ok?{result:1,citations:[{source:p.source,line:1}]}:0;';
	const search = 'const p=await tools.MatchLines({pattern:"^原文",glob:"*.md",head_limit:1});return {result:1,citations:p.lines};';
	for (const first of [read, search]) {
		for (const action of ['改写', '撤销文本资格']) {
			await writeFile(path, '原文一\n原文二\n');
			const request = { ...context.task.request };
			const readFiles = new Map<string, string>();
			let change = false;
			const execute = (input: unknown) => executor.execute({ id: 'receipt', name: 'run_code', input }, {
				...context, task: { ...context.task, request }, readFiles,
				projectRules: {
					async include(file) {
						if (change && file === path) {
							change = false;
							if (action === '改写') await writeFile(path, '改写后的第一行\n');
							else request.refs = [{ path: 'note.md', pastedImage: true }];
						}
						return false;
					},
					context: () => '', incomplete: () => false,
				},
			});
			const initial = await execute({ code: first });
			assert.equal(initial.isError, false, initial.content);
			const { evidence } = JSON.parse(initial.content) as { evidence: string };
			const verify = async () => JSON.parse((await execute({ verify: evidence })).content) as { verified: boolean; reread?: string[] };
			assert.equal((await verify()).verified, true);
			change = true;
			const again = await execute({ code: read });
			assert.equal(change, false);
			assert.doesNotMatch(again.content, /原文一/u);
			if (action === '改写') assert.match(again.content, /改写后的第一行/u);
			else assert.equal((JSON.parse(again.content) as { result: number }).result, 0);
			assert.deepEqual((await verify()).reread, ['note.md']);
		}
	}
});

void test('读取正文期间收窄到单行或失去文本资格时，不向只读程序交付原范围', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	await writeFile(join(cwd, 'note.md'), '已撤回的首行\n保留的第二行\n');
	const read = context.app.vault.readBinary.bind(context.app.vault);
	const code = 'const p=await tools.Read({file_path:"note.md"});return p.ok?p.lines.map(x=>x.text):[];';
	for (const narrow of [true, false]) {
		let loaded = false;
		const request = { ...context.task.request };
		const spy = t.mock.method(context.app.vault, 'readBinary', async (file: TFile) => {
			const bytes = await read(file);
			loaded = true;
			if (!narrow) request.refs = [{ path: 'note.md', pastedImage: true }];
			return bytes;
		});
		const response = await executor.execute({ id: 'read', name: 'run_code', input: { code } }, {
			...context, readFiles: new Map(), task: { ...context.task, request },
			permissions: { ...context.permissions, readLines: () => loaded && narrow ? [2, 2] : undefined },
		});
		spy.mock.restore();
		assert.ok(loaded);
		assert.deepEqual((JSON.parse(response.content) as { result: string[] }).result, narrow ? ['保留的第二行'] : []);
	}
});

void test('交付只读批次前复核路径、正文和工具授权，仍在范围内的单行可以返回', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const path = join(cwd, 'note.md');
	await writeFile(path, '首行\n第二行\n');
	await writeFile(join(cwd, 'other.md'), '其他笔记\n');
	const one = 'const p=await tools.Read({file_path:"note.md",offset:2,limit:1});return p.lines[0].text;';
	const many = 'const p=await tools.ReadMany(["note.md","other.md"]);return p[0].lines[0].text;';
	const glob = 'return (await tools.Glob({pattern:"*.md"})).paths;';
	const matches = 'return (await tools.MatchLines({pattern:"第二行",glob:"*.md"})).lines.length;';
	for (const [tool, code, change] of [
		['Read', one, '保留第二行'], ['Read', one, '收窄到首行'], ['Read', many, '撤销'],
		['Glob', glob, '撤销'], ['Grep', matches, '收窄到首行'], ['Grep', matches, '停用工具'],
	] as const) {
		let completed = 0;
		const changed = () => completed === (code === many ? 2 : 1);
		const reply = await executor.execute({ id: 'files', name: 'run_code', input: { code } }, {
			...context, readFiles: new Map(), programmaticConcurrency: 2,
			permissions: {
				...context.permissions,
				canRead: f => context.permissions.canRead(f) && !(changed() && f === path && change === '撤销'),
				canCallTool: item => !(changed() && item.name === tool && change === '停用工具'),
				readLines: f => !changed() || f !== path ? undefined : change === '保留第二行' ? [2, 2] : change === '收窄到首行' ? [1, 1] : undefined,
			},
			recordAudit: async event => {
				if (event.kind === 'tool' && event.tool === tool && event.phase === 'end') completed++;
			},
		});
		assert.ok(changed());
		if (change === '保留第二行') {
			assert.equal(reply.isError, false, reply.content);
			assert.equal((JSON.parse(reply.content) as { result: string }).result, '第二行');
		} else {
			assert.equal(reply.isError, true, reply.content);
			assert.match(reply.content, /text eligibility changed|access changed during collection/u);
			assert.doesNotMatch(reply.content, /首行|第二行|note\.md/u);
		}
	}
});

void test('按行取证只传一份路径和行号，空行与含冒号的原文仍可逐字引用', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const name = '项目合并会议纪要与版本确认记录'.repeat(3) + '.md';
	const lines = Array.from({ length: 160 }, (_, i) => i === 0 ? '' : '结果:🧭:' + i + '长'.repeat(166));
	await writeFile(join(cwd, name), lines.join('\r\n') + '\r\n');
	const code = `const p=await tools.MatchLines({glob:"*.md",pattern:"^"});
		return {result:[p.complete,p.lines.length],citations:[p.lines[0],p.lines[8],p.lines.at(-1)]};`;
	const result = await executor.execute({ id: 'quote', name: 'run_code', input: { code } }, context);
	assert.equal(result.isError, false, result.content);
	assert.deepEqual(JSON.parse(result.content), {
		result: [true, 160], citations: [0, 8, 159].map(i => ({ path: name, line: i + 1, quote: lines[i] })),
		toolCalls: 1, evidence: 'PTC-1',
	});
});

void test('跨块续页能穿插普通读取，换到下一个文件后重新按授权范围取证', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const group = { 'a.md': [2049, 2050, 3073, 3074], 'b.md': [3, 1026, 3500] };
	for (const [file, lines] of Object.entries(group)) {
		const marks = new Set([1, ...lines, 3501]);
		const rows = Array.from({ length: 3501 }, (_, i) =>
			(marks.has(i + 1) ? '选中🧭:' : '其他文字:') + file + ':' + (i + 1) + ['\r', '\r\n', '\n'][i % 3]);
		await writeFile(join(cwd, file), rows.join(''));
	}
	context.permissions.readLines = () => [2, 3500];
	const code = `let offset=0,pages=0,out=[];
		do {
			const p=await tools.MatchLines({pattern:"^选中",glob:"*.md",head_limit:2,offset});
			if(!p.ok||p.partial)throw Error("未读完");
			out.push(...p.lines);
			if(++pages===1) {
				const read=await tools.Read({file_path:'a.md',offset:3456,limit:1});
				if(!read.ok||read.lines[0].line!==3456)throw Error("读取重定位失败");
			}
			offset=p.nextOffset;
		} while(offset!==undefined);
		return {result:pages,citations:out};`;
	const r = await executor.execute({ id: 'mixed', name: 'run_code', input: { code } }, context);
	assert.equal(r.isError, false, r.content);
	const receipt = JSON.parse(r.content) as { result: number; citations: unknown[]; incomplete?: unknown };
	assert.equal(receipt.result, 4);
	assert.equal(receipt.incomplete, undefined);
	assert.deepEqual(receipt.citations, Object.entries(group).flatMap(([path, lines]) =>
		lines.map(line => ({ path, line, quote: '选中🧭:' + path + ':' + line }))));
});

void test('忽略大小写的纯文本搜索仍按原引擎处理不同文字、特殊折叠与首尾锚点', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const lines = ['正文', '正文 12', 'x正文', '正文x', '正文1', '🧭正文', '𠮷', '𠮷字', '漢字', '漢字、カナ', '한글',
		'大K', '大k', '大K', 'ſ', 's', 'S', 'Σ', 'σ', 'ς', 'İ', 'i', 'ß', 'ẞ', '①', '𐐀', '𐐨', 'É', 'é', 'e\u0301'];
	const patterns = ['正文', '^正文', '正文$', '^正文$', '^正文 12$', '正文1', '^🧭正文', '^𠮷$', '漢字', 'カナ$', '한글',
		'大k', 'K$', '^s$', 'Σ', 'i', 'ẞ', '①', '𐐀', 'é', 'e\u0301', '^[漢正]', '正.*1$', '(正文|漢字)'];
	await writeFile(join(cwd, 'sample.md'), lines.join('\r\n'));
	for (const pattern of patterns) {
		const matcher = RE2JS.compile(pattern, RE2JS.CASE_INSENSITIVE);
		const count = lines.filter(line => matcher.test(line)).length;
		const input = { path: 'sample.md', pattern, '-i': true, output_mode: 'count' };
		const result = await executor.execute({ id: 'case', name: 'Grep', input }, context);
		assert.equal(result.isError, false, pattern);
		assert.equal(result.content, 'sample.md:' + count, pattern);
	}
});

void test('分段搜索的首尾锚点、转义、大小写与普通正则一致，块尾的换行只计一次', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const lines = ['如约', '🧭:', 'X如约', '如约X', '甲如约乙', 'aBc', 'ABC', 'a.c', 'a$c', 'a^c', '', '𠮷', 'é', 'e\u0301'];
	const patterns = ['如约', '^如约', '如约$', '^如约$', '𠮷$', '^🧭:', 'é', '^ABC$', 'a\\.c', 'a\\$c', 'a\\^c', 'a.c', '^[甲乙]', '^如约|乙$', '^$'];
	for (const [size, separator] of [[29_999, '\r\n'], [30_000, '\r'], [30_001, '\n']] as const) {
		await writeFile(join(cwd, 'note.md'), '长'.repeat(size) + separator + lines.join('\r\n') + '\r\n');
		for (const pattern of patterns) {
			const insensitive = pattern === '^ABC$';
			const reference = RE2JS.compile(pattern, insensitive ? RE2JS.CASE_INSENSITIVE : 0);
			const expected = lines.flatMap((line, i) => reference.test(line) ? [`note.md:${i + 2}:${line}`] : []);
			const input = { path: 'note.md', pattern, '-i': insensitive, output_mode: 'content' };
			const result = await executor.execute({ id: 'boundary', name: 'Grep', input }, context);
			assert.equal(result.isError, false, result.content);
			assert.equal(result.content, expected.join('\n'), pattern);
		}
	}
});

void test('查找未命中时仍在原来的 1024 行边界检查取消，不扫描授权外的行', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const file = join(cwd, 'scan.md');
	await writeFile(file, Array.from({ length: 4100 }, (_, i) => 'gate:' + (i + 1)).join('\r\n'));
	const controller = new AbortController();
	context.signal = controller.signal;
	context.permissions.readLines = () => [37, 3801];
	const pattern = '^[a-z]+:[0-9]+Z$';
	const matcher = RE2JS.compile(pattern);
	const check = matcher.test.bind(matcher);
	const compile = RE2JS.compile.bind(RE2JS);
	t.mock.method(RE2JS, 'compile', (source: string, flags?: number) => source === pattern ? matcher : compile(source, flags));
	let first = '', last = '', scanned = 0;
	t.mock.method(matcher, 'test', (text: string | number[] | Uint8Array) => {
		if (typeof text === 'string' && text.startsWith('gate:')) {
			first ||= text;
			last = text;
			scanned++;
			if (text === 'gate:1040') controller.abort(new Error('停止扫描'));
		}
		return check(text);
	});
	const grep = searchTools().find(tool => tool.name === 'Grep')!;
	const job = await grep.prepare({ path: 'scan.md', pattern, output_mode: 'count' }, context);
	await assert.rejects(async () => job.run(), /停止扫描/u);
	assert.deepEqual([first, last, scanned], ['gate:37', 'gate:2048', 2048 - 36]);
});

void test('按块计数只统计授权范围，首尾、空行和跨块的相邻命中各计一次', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const blanks = new Set([36, 1023, 2049, 3072, 4099]);
	const rows = Array.from({ length: 4100 }, (_, i) => blanks.has(i + 1) ? '' : 'ITeM:' + (i + 1));
	await writeFile(join(cwd, 'scan.md'), rows.join('\r\n') + '\r\n');
	for (const [first, last] of [[37, 3801], [1024, 1025], [2049, 2049], [3072, 4100]] as const) {
		context.permissions.readLines = () => [first, last];
		const visible = rows.slice(first - 1, last);
		for (const [pattern, hits] of [
			['^(?i:item)|行', visible.filter(Boolean).length],
			['^$', visible.filter(line => !line).length],
			['^ITeM:102', visible.filter(line => line.startsWith('ITeM:102')).length],
		] as const) {
			const input = { pattern, path: 'scan.md', output_mode: 'count' };
			const result = await executor.execute({ id: 'count', name: 'Grep', input }, context);
			assert.equal(result.isError, false, result.content);
			assert.equal(result.content, hits ? `scan.md:${hits}` : 'No matches.');
		}
	}
});

void test('七种文件工具在准备前拒绝额外字段、错误类型与无效枚举，受限工具先核对完全访问', async t => {
	const { context, prepare, cwd } = await fileToolsFixture(t);
	const file = { file_path: 'note.md' };
	const bad = [
		['Read', { ...file, limit: 0 }, /limit/u],
		['Write', { ...file, content: ['private'] }, /content/u],
		['Edit', { ...file, old_string: 'old', new_string: 'new', replace_all: 'false' }, /replace_all/u],
		['NotebookEdit', { notebook_path: 'lab.ipynb', edit_mode: 'private' }, /edit_mode/u],
		['BackupFile', { ...file, extra: 'private' }, /Available fields/u],
		['RestoreFile', { ...file, backup_path: 1 }, /backup_path/u],
		['DeleteFile', { file_path: { value: 'private' } }, /file_path/u],
	] as const;
	for (const tool of backupTools()) {
		const denied = tool.prepare(null, context);
		assert.ok(denied instanceof Promise);
		await assert.rejects(denied, /Requires full access/u);
	}
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	for (const [name, input, detail] of bad) {
		await assert.rejects(prepare(name, input), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.match(error.message, detail);
			assert.doesNotMatch(error.message, /private/u);
			return true;
		});
	}
	assert.deepEqual(await fs.readdir(cwd), []);
});

void test('读取探测与普通读取使用相同校验，旧调用可省略分页，探测本身不登记读取或审批', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const file = { file_path: 'note.md' };
	await writeFile(join(cwd, file.file_path), '第一行\n第二行');
	const registration = readTools()[0]!;
	const standard = await registration.prepareConcurrent!(file, context);
	assert.ok(!('parallelReadKey' in standard));
	assert.equal(registration, readTool);
	const stat = await fs.stat(join(cwd, file.file_path));
	assert.deepEqual(standard.resourceKeys, ['file:' + stat.dev + '/' + stat.ino]);
	for (const probe of [
		readTool.prepare.bind(readTool),
		readTool.prepareConcurrent!.bind(readTool),
	]) {
		for (const bad of [{ offset: -1 }, { limit: 1.1 }, { annotations_only: 0 }, { limit: Number.MAX_SAFE_INTEGER + 1 }, { unknown: undefined }]) {
			await assert.rejects(async () => probe({ ...file, ...bad }, context), /must be|Invalid tool arguments/u);
		}
		const operation = await probe({ ...file, offset: undefined, limit: undefined }, context);
		assert.equal(operation.approval, undefined);
		assert.equal(operation.resourceKeys?.length, 1);
		assert.equal(context.readFiles.size, 0);
	}
});

void test('分段读取只合并已交付的同一版本，程序化读取和仅生成的回执都不能解锁覆盖', async t => {
	const { context, cwd, prepare } = await fileToolsFixture(t);
	const path = join(cwd, 'note.md');
	const file = { file_path: 'note.md' };
	await writeFile(path, 'A\nB');
	const offer = async (offset: number) => {
		const output = await (await prepare('Read', { ...file, offset, limit: 1 })).run();
		assert.ok(typeof output !== 'string' && 'fileRead' in output);
		const message: Message = { role: 'tool', content: output.content };
		context.readDelivery.remember(message, output.fileRead);
		return message;
	};
	const overwrite = () => prepare('Write', { ...file, content: '整篇替换' });
	context.readDelivery.accept([await offer(1)]);
	await writeFile(path, 'C\nB');
	context.readDelivery.accept([await offer(2)]);
	await assert.rejects(overwrite(), /same version/u);
	const first = await offer(1);
	context.readDelivery.accept([{ ...first }]);
	await assert.rejects(overwrite(), /same version/u);
	const page = await readTool.prepare(file, {
		...context, programmaticRead: true, readProgramFile: async () => 'C\nB',
		programmaticReadPage: result => assert.equal(result.lines.get(1), 'C'),
	});
	assert.equal(typeof await page.run(), 'string');
	await assert.rejects(overwrite(), /same version/u);
	context.readDelivery.accept([first]);
	assert.equal((await overwrite()).approval?.after, '整篇替换');
	assert.equal(await readFile(path, 'utf8'), 'C\nB');
});

void test('审批保留原文、改成空正文和新建笔记分别交付原有快照格式', async t => {
	const { context, cwd, run } = await fileToolsFixture(t);
	const executor = createToolExecutor(createToolRegistry([writeTools]));
	const file = { file_path: 'note.md' };
	const path = join(cwd, file.file_path);
	await writeFile(path, '原文');
	await run('Read', file);
	const write = (text: string, target = file.file_path) => executor.execute({
		id: 'change', name: 'Write', input: { file_path: target, content: '拟稿', intent: '修改' },
	}, { ...context, approve: async preview => {
		assert.equal(preview.editableNote, true);
		return { allow: true, editedContent: text };
	} });
	const kept = await write('原文');
	assert.match(kept.content, /user kept the original text/u);
	assert.equal(kept.noteChange, undefined);
	assert.equal(await readFile(path, 'utf8'), '原文');
	const cleared = await write('');
	assert.equal(cleared.isError, false, cleared.content);
	assert.deepEqual(cleared.noteChange, { path: 'note.md', before: '原文', after: '' });
	assert.equal(await readFile(path, 'utf8'), '');
	const created = await write('批准正文', 'created.md');
	assert.deepEqual(created.noteChange, { path: 'created.md', before: undefined, after: '批准正文' });
	assert.equal(await readFile(join(cwd, 'created.md'), 'utf8'), '批准正文');
	assert.ok(created.content.endsWith('the text actually saved:\n\n批准正文'));
});

void test('超出快照大小的笔记只返回省略标记，图片与批注不产生正文凭据', async t => {
	const { context, prepare, cwd } = await fileToolsFixture(t);
	const file = { file_path: 'note.md' };
	const saved = await (await prepare('Write', { ...file, content: 'x'.repeat(70_000) })).run();
	assert.ok(typeof saved !== 'string' && 'noteChange' in saved);
	assert.deepEqual(saved.noteChange, { path: file.file_path, omitted: true });
	context.readFiles.clear();
	context.readNoteAnnotations = async () => '批注\n第一条';
	const annotations = await (await prepare('Read', { ...file, annotations_only: true })).run();
	assert.equal(typeof annotations, 'string');
	await writeFile(join(cwd, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64'));
	const image = await (await prepare('Read', { file_path: 'pixel.png' })).run();
	assert.ok(typeof image !== 'string' && 'images' in image && image.images?.[0]?.mimeType === 'image/png');
	assert.ok(!('fileRead' in image));
	assert.equal(context.readFiles.size, 0);
});

void test('文件执行成功后校验或渲染失败只写入一次，审计区分操作异常和回执异常', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	const path = join(cwd, 'attempts.txt');
	const tool = defineTool({
		name: 'FileFixture', description: '测试文件回执', isReadOnly: false, effects: ['file-write'],
		inputSchema: objectSchema({ mode: { type: 'string' } }, ['mode']),
		outputSchema: objectSchema({ status: { type: 'string' } }, ['status']),
		prepare({ mode }) {
			return { approval: { title: '写入', target: path }, async run() {
				if (mode === 'before') throw new Error('写入前中止');
				await fs.appendFile(path, mode + '\n');
				return mode === 'invalid' ? { status: mode, extra: 'private' } : { status: mode };
			} };
		},
		render(output) {
			if (output.status === 'async') return Promise.reject(new Error('private'));
			throw new Error('private');
		},
	});
	const executor = createToolExecutor(createToolRegistry([() => [tool]]));
	const errors: Array<[string, boolean]> = [];
	context.approve = async () => true;
	context.recordAudit = async event => {
		if (event.kind === 'error') errors.push([event.code, event.retryable]);
	};
	for (const mode of ['before', 'invalid', 'sync', 'async']) {
		const result = await executor.execute({ id: mode, name: tool.name, input: { mode } }, context);
		assert.equal(result.isError, true);
		assert.match(result.content, mode === 'before' ? /写入前中止/u : /executed.*do not repeat/u);
		assert.doesNotMatch(result.content, /private/u);
	}
	assert.equal(await readFile(path, 'utf8'), 'invalid\nsync\nasync\n');
	const receiptFailure = ['file-result-processing-failed', false];
	assert.deepEqual(errors, [['Error', false], receiptFailure, receiptFailure, receiptFailure]);
});

void test('备份恢复的空文件和二进制字节不经文本转换，重复恢复不再产生改动', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const { executor } = createToolLayer();
	const changes: string[] = [];
	const rollbacks: string[] = [];
	context.recordFileChange = async event => { changes.push(event.operation); };
	context.recordRollback = async event => { rollbacks.push(event.result); };
	for (const bytes of [Buffer.alloc(0), Buffer.from([0, 255, 128, 65])]) {
		const file_path = 'raw-' + bytes.length + '.bin';
		const path = join(cwd, file_path);
		await writeFile(path, bytes);
		const backup = await executor.execute({ id: 'copy', name: 'BackupFile', input: { file_path } }, context);
		assert.equal(backup.isError, false, backup.content);
		const saved = JSON.parse(backup.content) as { source: string; backup: string };
		assert.equal(saved.source, file_path);
		await writeFile(path, '不同内容');
		const input = { file_path, backup_path: saved.backup };
		const restore = () => executor.execute({ id: 'restore', name: 'RestoreFile', input }, context);
		const restored = await restore();
		assert.ok(restored.content.includes('(' + bytes.length + ' bytes)'), restored.content);
		assert.equal(restored.execution?.destructive, true);
		assert.deepEqual(await readFile(path), bytes);
		assert.match((await restore()).content, /File unchanged/u);
	}
	assert.deepEqual(rollbacks, ['restored', 'unchanged', 'restored', 'unchanged']);
	assert.deepEqual(changes, ['modified', 'modified']);
});

void test('文件已经落盘后逐条隔离记录故障，保留真实回执、变更顺序和读取凭据', async t => {
	const { context, cwd, outside, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const { executor } = createToolLayer();
	const file = { file_path: 'note.md' };
	const path = join(cwd, file.file_path);
	const changes: string[] = [];
	const rollbacks: string[] = [];
	const checkpoints: string[] = [];
	const ends = new Map<string, Extract<import('../../types').ConversationAudit, { kind: 'tool' }>>();
	const entries: object[] = [];
	context.recordAudit = async audit => {
		entries.push({ type: 'audit', audit });
		if (audit.kind === 'tool' && audit.phase === 'end') ends.set(audit.callId, audit);
		if (audit.kind === 'checkpoint') {
			checkpoints.push(audit.callId!);
			throw new Error('PRIVATE_LOG checkpoint');
		}
	};
	context.recordFileChange = receipt => {
		entries.push({ type: 'file-change', receipt });
		changes.push(receipt.callId + '/' + receipt.operation);
		throw new Error('PRIVATE_LOG receipt');
	};
	context.recordRollback = async rollback => {
		entries.push({ type: 'rollback', rollback });
		rollbacks.push(rollback.callId + '/' + rollback.result);
		throw new Error('PRIVATE_LOG rollback');
	};
	const execute = async (id: string, name: string, input: unknown, issues: string[]) => {
		const result = await executor.execute({ id, name, input }, context);
		assert.equal(result.isError, false, result.content);
		assert.doesNotMatch(JSON.stringify(result), /PRIVATE_LOG/u);
		assert.deepEqual(result.execution?.completionIssues, issues);
		assert.equal(result.execution?.fileCommitted, id === 'same' ? undefined : true);
		assert.equal(ends.get(id)?.ok, true);
		assert.equal(ends.get(id)?.fileCommitted, result.execution?.fileCommitted);
		assert.deepEqual(ends.get(id)?.completionIssues, issues);
		return result;
	};
	const created = await execute('create', 'Write', { ...file, content: 'alpha' }, ['file-change']);
	assert.equal(await readFile(path, 'utf8'), 'alpha');
	assert.ok(created.noteChange && context.readFiles.has(path));
	const saved = await execute('copy', 'BackupFile', file, ['checkpoint']);
	const backup = (JSON.parse(saved.content) as { backup: string }).backup;
	await run('Read', file);
	const edit = await execute('edit', 'Edit', { ...file, old_string: 'alpha', new_string: 'beta' }, ['file-change']);
	assert.deepEqual(edit.noteChange, { path: 'note.md', before: 'alpha', after: 'beta' });
	assert.equal(await readFile(path, 'utf8'), 'beta');
	const restore = { ...file, backup_path: backup };
	await execute('restore', 'RestoreFile', restore, ['rollback', 'file-change']);
	assert.equal(await readFile(path, 'utf8'), 'alpha');
	assert.equal(context.readFiles.has(path), false);
	await execute('same', 'RestoreFile', restore, ['rollback']);
	assert.ok((await executor.execute({ id: 'no-read', name: 'DeleteFile', input: file }, context)).isError);
	await run('Read', file);
	await execute('delete', 'DeleteFile', file, ['file-change']);
	assert.equal(context.readFiles.has(path), false);
	await assert.rejects(readFile(path), { code: 'ENOENT' });
	const notebook = join(outside, 'case.ipynb');
	await writeFile(notebook, JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {},
		cells: [{ id: 'old', cell_type: 'code', source: ['x=1'], metadata: {}, execution_count: 1, outputs: [] }] }));
	await run('Read', { file_path: notebook });
	await execute('cell', 'NotebookEdit', { notebook_path: notebook, cell_id: 'old', new_source: 'x=2' }, ['file-change']);
	assert.match(await readFile(notebook, 'utf8'), /x=2/u);
	assert.deepEqual(checkpoints, ['copy']);
	assert.deepEqual(rollbacks, ['restore/restored', 'same/unchanged']);
	assert.deepEqual(changes, ['create/created', 'edit/modified', 'restore/modified', 'delete/deleted', 'cell/modified']);
	for (const entry of entries) {
		const row = JSON.stringify({ taskId: context.task.id, ...entry });
		assert.doesNotMatch(row, /PRIVATE_LOG/u);
		assert.ok(isMainEntry(JSON.parse(row)), row);
	}
});

void test('删除落盘但变更登记尚未完成时，同一路径不能重建，其他路径可独立提交', async t => {
	const { context, cwd, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const { executor } = createToolLayer();
	const file = { file_path: 'note.md' };
	await writeFile(join(cwd, file.file_path), 'before');
	await run('Read', file);
	const write = (file_path: string) => executor.execute({ id: 'create', name: 'Write', input: { file_path, content: 'after' } }, context);
	let nested = 0;
	context.recordFileChange = async event => {
		if (event.operation !== 'deleted') return;
		nested++;
		const conflict = await write(file.file_path);
		assert.ok(conflict.isError);
		assert.match(conflict.content, /Another task/u);
		assert.equal((await write('other.md')).isError, false);
		nested++;
	};
	const result = await executor.execute({ id: 'remove', name: 'DeleteFile', input: file }, context);
	assert.equal(result.execution?.completionIssues, undefined);
	assert.equal(nested, 2);
	assert.equal((await write(file.file_path)).isError, false);
});

void test('原子替换后的清理故障不会掩盖成功，替换前失败也不会被清理故障覆盖', async t => {
	const { context, cwd, outside, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const path = join(outside, 'example.txt');
	const input = { file_path: path, old_string: 'before', new_string: 'after' };
	await writeFile(path, 'before');
	await run('Read', { file_path: path });
	const changes: string[] = [];
	context.recordFileChange = async row => { changes.push(row.callId!); };
	const { executor } = createToolLayer();
	const remove = fs.rm, move = fs.rename;
	const cleanup = t.mock.method(fs, 'rm', async (...args: Parameters<typeof remove>) => {
		if (String(args[0]).startsWith(join(outside, '.scribe-ai-'))) throw new Error('PRIVATE_CLEANUP');
		return remove(...args);
	});
	let blocked = true;
	const replace = t.mock.method(fs, 'rename', async (...args: Parameters<typeof move>) => {
		if (blocked && args[1] === path) throw new Error('目标文件被锁定');
		return move(...args);
	});
	syncBuiltinESMExports();
	try {
		const failed = await executor.execute({ id: 'before', name: 'Edit', input }, context);
		assert.ok(failed.isError);
		assert.match(failed.content, /^目标文件被锁定.*Backup saved to:/u);
		assert.ok(failed.execution?.progress?.kind === 'backup');
		assert.equal(await readFile(join(cwd, failed.execution.progress.backup), 'utf8'), 'before');
		assert.equal(failed.execution?.fileCommitted, undefined);
		assert.equal(await readFile(path, 'utf8'), 'before');
		blocked = false;
		const saved = await executor.execute({ id: 'after', name: 'Edit', input }, context);
		assert.equal(saved.isError, false, saved.content);
		assert.equal(saved.execution?.fileCommitted, true);
		assert.deepEqual(saved.execution?.completionIssues, ['cleanup']);
		assert.doesNotMatch(saved.content, /PRIVATE_CLEANUP/u);
		assert.equal(await readFile(path, 'utf8'), 'after');
		assert.deepEqual(changes, ['after']);
	} finally {
		replace.mock.restore();
		cleanup.mock.restore();
		syncBuiltinESMExports();
	}
});

void test('批注登记失败和提交后取消不会撤销正文或生成相反的审计结论', async t => {
	const { context, cwd, run, directory } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const { executor } = createToolLayer();
	const path = 'note.md', quote = '初稿', replacement = '修订稿';
	await writeFile(join(cwd, path), quote);
	const service = createAnnotations(context.app, normalizeSettings(null), join(directory, 'annotations.json'));
	t.after(() => service.dispose());
	await service.load();
	service.create({ path, kind: 'comment', from: 0, to: quote.length, quote, original: quote, plain: quote,
		body: '修订', ...contextOf(quote, 0, quote.length) });
	const key = /"annotation_key":"([^"]+)"/u.exec((await service.block(path, quote))!)![1]!;
	context.prepareAnnotationEdit = (...args) => ({
		...service.prepareEdit(...args), commit: async () => { throw new Error('PRIVATE_NOTE'); },
	});
	await run('Read', { file_path: path });
	const controller = new AbortController();
	context.signal = controller.signal;
	const events: string[] = [];
	context.recordFileChange = async row => { events.push(row.operation); controller.abort(); };
	context.recordAudit = async row => {
		if (row.kind === 'tool') events.push(row.phase + '/' + String(row.ok));
	};
	const result = await executor.execute({ name: 'Edit', id: 'annotation',
		input: { file_path: path, old_string: quote, new_string: replacement, annotation_key: key } }, context);
	assert.equal(result.isError, false, result.content);
	assert.match(result.content, /saving annotation status failed/u);
	assert.doesNotMatch(result.content, /PRIVATE_NOTE/u);
	assert.equal(await readFile(join(cwd, path), 'utf8'), replacement);
	assert.deepEqual(result.execution?.completionIssues, ['annotation']);
	assert.equal(result.execution?.fileCommitted, true);
	assert.deepEqual(events, ['start/undefined', 'modified', 'end/true']);
});

for (const stage of ['创建等待', '宿主回调', '磁盘替换'] as const) {
	void test('文件最终提交前撤权 ' + stage, async t => {
		const { context, cwd, outside } = await fileToolsFixture(t);
		const { executor } = createToolLayer();
		const path = stage === '磁盘替换' ? join(outside, 'test.txt') : join(cwd, 'note.md');
		let enabled = true;
		let revoked = false;
		const revoke = () => { enabled = false; revoked = true; };
		context.permissions = await createPermissionPolicy(cwd, 'test-config', [], () => enabled, 'full-access');
		if (stage !== '创建等待') {
			await writeFile(path, 'before');
			const read = await executor.execute({ id: 'r', name: 'Read', input: { file_path: path } }, context);
			assert.ok(!read.isError, read.content);
			assert.ok(read.fileRead);
			const message: Message = { role: 'tool', content: read.content };
			context.readDelivery.remember(message, read.fileRead);
			context.readDelivery.accept([message]);
		}
		const process = context.app.vault.process.bind(context.app.vault);
		if (stage === '创建等待') context.beforeFileCommit = async () => { await Promise.resolve(); revoke(); };
		if (stage === '宿主回调') context.app.vault.process = (file, update) => process(file, source => { revoke(); return update(source); });
		const chmod = fs.chmod;
		const hook = t.mock.method(fs, 'chmod', async (...args: Parameters<typeof chmod>) => {
			await chmod(...args);
			if (stage === '磁盘替换' && String(args[0]).endsWith('content')) revoke();
		});
		syncBuiltinESMExports();
		try {
			const result = await executor.execute({ id: 'w', name: 'Write', input: { file_path: path, content: 'after' } }, context);
			assert.ok(revoked, result.content);
			assert.match(result.content, /not authorized|permissions/u);
			assert.ok(result.isError);
			assert.equal(await readFile(path, 'utf8').catch(() => undefined), stage === '创建等待' ? undefined : 'before');
		} finally {
			hook.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

void test('已索引笔记按用户偏好移到回收站，超出快照上限的中英文内容仍能从备份逐字节恢复', async t => {
	const { context, cwd, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const file = { file_path: 'note.md' }, path = join(cwd, file.file_path);
	let calls = 0;
	context.app.vault.trash = async () => assert.fail('must respect the user’s trash preference');
	context.app.fileManager.trashFile = async entry => {
		assert.equal(entry.path, file.file_path);
		await rename(path, join(cwd, 'trash-' + ++calls));
	};
	context.recordFileChange = async () => {};
	for (const source of ['中文原稿。\r\n'.repeat(5000), 'Original note.\n'.repeat(7000)]) {
		const bytes = Buffer.from('\uFEFF' + source);
		assert.ok(bytes.length > 65_536);
		await writeFile(path, bytes);
		await run('Read', file);
		const result = await run('DeleteFile', file);
		const backup = /Backed up the original before deletion to (.+)\./u.exec(result)?.[1];
		assert.ok(backup, result);
		assert.deepEqual(await readFile(join(cwd, backup)), bytes);
		assert.deepEqual(await readFile(join(cwd, 'trash-' + calls)), bytes);
		await assert.rejects(readFile(path), { code: 'ENOENT' });
		await run('RestoreFile', { ...file, backup_path: backup });
		assert.deepEqual(await readFile(path), bytes);
	}
	assert.equal(calls, 2);
});

void test('回收站接口缺失、调用失败或索引路径不符时保留原件和备份，不降级为永久删除', async t => {
	const { context, cwd, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const input = { file_path: 'note.md' }, path = join(cwd, input.file_path);
	await writeFile(path, 'original');
	await run('Read', input);
	const { executor } = createToolLayer();
	const changes: string[] = [];
	context.recordFileChange = async event => { changes.push(event.operation); };
	let calls = 0;
	context.app.fileManager.trashFile = async () => { calls++; throw new Error('trash failed'); };
	const check = async (id: string, error: RegExp) => {
		const result = await executor.execute({ id, name: 'DeleteFile', input }, context);
		assert.ok(result.isError && result.execution?.progress?.kind === 'backup', result.content);
		assert.match(result.content, error);
		assert.equal(result.execution.fileCommitted, undefined);
		assert.equal(await readFile(path, 'utf8'), 'original');
		assert.equal(await readFile(join(cwd, result.execution.progress.backup), 'utf8'), 'original');
		assert.equal(calls, 1);
	};
	await check('failed', /trash failed/u);
	const stale = context.app.vault.getFileByPath(input.file_path);
	assert.ok(stale);
	stale.path = 'other.md';
	const lookup = t.mock.method(context.app.vault, 'getFileByPath', () => stale);
	await check('stale', /File changed/u);
	lookup.mock.restore();
	Reflect.deleteProperty(context.app.fileManager, 'trashFile');
	await check('missing', /trash is unavailable/iu);
	assert.equal(changes.includes('deleted'), false);
});

void test('删除前副本同长度损坏或备份目录不可用，原文件和回收站均不动', async t => {
	const { context, cwd, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const file = { file_path: 'note.md' }, path = join(cwd, file.file_path);
	context.app.fileManager.trashFile = async () => assert.fail('trash should not be reached');
	await writeFile(path, 'first');
	await run('Read', file);
	const move = fs.rename;
	const hook = t.mock.method(fs, 'rename', async (...args: Parameters<typeof move>) => {
		await move(...args);
		if (String(args[1]).endsWith('.bak')) await writeFile(args[1], 'other');
	});
	syncBuiltinESMExports();
	try {
		await assert.rejects(run('DeleteFile', file), /verification failed/u);
	} finally { hook.mock.restore(); syncBuiltinESMExports(); }
	const root = join(cwd, '.scribe-ai');
	await rm(root, { recursive: true });
	await writeFile(root, 'unavailable');
	await assert.rejects(run('DeleteFile', file), /数据目录无效/u);
	assert.equal(await readFile(path, 'utf8'), 'first');
});

for (const indexed of [true, false]) void test(`${indexed ? '回收站' : '磁盘'}删除只读一次待核对正文，读后换入同名文件、原地改写或撤权均不删除`, async t => {
	const { context, cwd, run, usedVaultApi } = await fileToolsFixture(t);
	let enabled = true;
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => enabled, 'full-access');
	const { executor } = createToolLayer();
	const input = { file_path: indexed ? 'note.md' : 'unindexed.md' }, path = join(cwd, input.file_path);
	const snapshots: (string | undefined)[] = [];
	context.recordFileChange = async e => { snapshots.push(e.change && 'before' in e.change ? e.change.before : undefined); };
	for (const mode of ['swap', 'identical', 'edit', 'disable', ...(process.platform === 'win32' ? [] : ['link']), 'ok']) {
		enabled = true;
		await writeFile(path, 'before');
		await run('Read', input);
		usedVaultApi.clear();
		const open = fs.open;
		let opens = 0;
		const unlinks = t.mock.method(fs, 'unlink');
		const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			const file = await open(...args);
			if (args[0] !== path) return file;
			opens++;
			const close = file.close.bind(file);
			const closeAndChange = async () => {
				await close();
				if (mode === 'disable') enabled = false;
				if (mode === 'edit') await writeFile(path, 'edited');
				if (mode === 'link') {
					await rename(path, path + '.link');
					await symlink(path + '.link', path);
				}
				if (mode === 'swap' || mode === 'identical') {
					await rename(path, path + '.' + mode);
					await writeFile(path, mode === 'swap' ? 'replacement' : 'before');
				}
			};
			// 关闭时读取流可能同步再次请求关闭，先保存同一个 Promise，再模拟一次变更。
			let closing: Promise<void> | undefined;
			file.close = () => closing ??= Promise.resolve().then(closeAndChange);
			return file;
		});
		syncBuiltinESMExports();
		try {
			const result = await executor.execute({ id: mode, name: 'DeleteFile', input }, context);
			assert.equal(opens, 1);
			assert.equal(unlinks.mock.calls.filter(call => call.arguments[0] === path).length, mode === 'ok' && !indexed ? 1 : 0);
			assert.equal(usedVaultApi.has('trashFile'), mode === 'ok' && indexed);
			if (mode === 'link') assert.ok((await fs.lstat(path)).isSymbolicLink());
			assert.equal(usedVaultApi.has('readBinary'), false);
			assert.equal(result.isError, mode !== 'ok', mode + result.content);
			if (mode !== 'ok') assert.equal(await readFile(path, 'utf8'), mode === 'swap' ? 'replacement' : mode === 'edit' ? 'edited' : 'before');
		} finally {
			hook.mock.restore();
			unlinks.mock.restore();
			syncBuiltinESMExports();
			if (mode === 'link') await fs.unlink(path);
		}
	}
	assert.deepEqual(snapshots, ['before']);
});

void test('磁盘编辑在最终读取关闭时失去授权或文件变化，保留并交付备份，不覆盖当前文件', async t => {
	for (const mode of ['replace', 'overwrite', 'revoke']) {
		const { context, cwd, outside, run } = await fileToolsFixture(t);
		let enabled = true;
		context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => enabled, 'full-access');
		const path = join(outside, 'draft.md');
		await writeFile(path, 'original');
		await run('Read', { file_path: path });
		const { open, rename } = fs;
		let copied = false, injected = false, writes = 0, checkpoint = '';
		const move = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
			await rename(...args);
			if (String(args[1]).endsWith('.bak')) copied = true;
			if (args[1] === path) writes++;
		});
		const hook = t.mock.method(fs, 'open', async (...args: Parameters<typeof open>) => {
			const file = await open(...args);
			if (copied && args[0] === path && !injected) {
				const close = file.close.bind(file);
				file.close = async () => {
					injected = true;
					if (mode === 'revoke') enabled = false;
					else {
						if (mode === 'replace') await rename(path, path + '.old');
						await writeFile(path, mode === 'replace' ? 'original' : 'modified externally');
					}
					await close();
				};
			}
			return file;
		});
		context.recordAudit = async row => { if (row.kind === 'checkpoint') checkpoint = row.backup; };
		syncBuiltinESMExports();
		try {
			const result = await createToolLayer().executor.execute({ id: mode, name: 'Edit',
				input: { file_path: path, old_string: 'original', new_string: 'mine' } }, context);
			assert.ok(injected && result.isError);
			assert.equal(writes, 0);
			assert.equal(result.execution?.fileCommitted, undefined);
			assert.ok(checkpoint && result.content.includes(checkpoint));
			assert.deepEqual(result.execution?.progress, { kind: 'backup', backup: checkpoint });
			assert.equal(await readFile(join(cwd, checkpoint), 'utf8'), 'original');
			assert.equal(await readFile(path, 'utf8'), mode === 'overwrite' ? 'modified externally' : 'original');
		} finally {
			move.mock.restore();
			hook.mock.restore();
			syncBuiltinESMExports();
		}
	}
});

void test('恢复备份期间等长改写并还原修改时间，仍要保留新内容和恢复前备份', async t => {
	const { context, cwd } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const { executor } = createToolLayer();
	const file = { file_path: 'restore.md' };
	const path = join(cwd, file.file_path);
	await writeFile(path, 'saved');
	const copy = await executor.execute({ id: 'copy', name: 'BackupFile', input: file }, context);
	const { backup } = JSON.parse(copy.content) as { backup: string };
	await writeFile(path, 'first');
	const stamp = new Date('2026-01-10T00:00:00Z');
	await fs.utimes(path, stamp, stamp);
	const rename = fs.rename;
	let hit = false, commits = 0;
	const hook = t.mock.method(fs, 'rename', async (...args: Parameters<typeof rename>) => {
		await rename(...args);
		if (args[1] === path) commits++;
		if (!hit && String(args[1]).endsWith('.bak')) {
			hit = true;
			await writeFile(path, 'other');
			await fs.utimes(path, stamp, stamp);
		}
	});
	syncBuiltinESMExports();
	try {
		let reported: string | undefined;
		context.recordRollback = async record => { reported = record.undo; };
		const result = await executor.execute({ id: 'restore', name: 'RestoreFile', input: { ...file, backup_path: backup } }, context);
		assert.ok(hit && result.isError);
		assert.equal(commits, 0);
		assert.equal(await readFile(path, 'utf8'), 'other');
		assert.ok(result.execution?.progress?.kind === 'backup');
		assert.equal(reported, result.execution.progress.backup);
		assert.equal(await readFile(join(cwd, result.execution.progress.backup), 'utf8'), 'first');
	} finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

void test('已备份的库外文件删除失败，只报告备份完成', async t => {
	const { context, cwd, outside, run } = await fileToolsFixture(t);
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const path = join(outside, 'keep.md');
	const input = { file_path: path };
	await writeFile(path, 'keep');
	await run('Read', input);
	const unlink = fs.unlink;
	const hook = t.mock.method(fs, 'unlink', async (...args: Parameters<typeof unlink>) => {
		if (args[0] === path) throw new Error('busy');
		await unlink(...args);
	});
	syncBuiltinESMExports();
	try {
		const result = await createToolLayer().executor.execute({ id: 'remove', name: 'DeleteFile', input }, context);
		assert.ok(result.isError && result.execution?.progress?.kind === 'backup', result.content);
		assert.equal(result.execution.fileCommitted, undefined);
		assert.equal(await readFile(path, 'utf8'), 'keep');
		assert.equal(await readFile(join(cwd, result.execution.progress.backup), 'utf8'), 'keep');
	} finally { hook.mock.restore(); syncBuiltinESMExports(); }
});

void test('一次脚本自动分页遍历短文本并计算，返回的行号支持出处核验，读取范围随权限收紧', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	for (let i = 1; i <= 37; i++) await writeFile(join(cwd, 'row-' + i + '.txt'), '行\n数值 ' + i);
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'batch', name: 'run_code', input: { code } }, { ...context, programmaticConcurrency: 4 });
	const reply = await run([
		'let total=0,count=0,ref; for await(const f of tools.TextFiles({pattern:"row-*.txt"})){',
		'const v=Number(f.text.split("\\n")[1].split(" ")[1]); count++; total+=v;',
		'if(v===37)ref={source:f.source,line:f.lines[1].line};',
		'} return {result:{count,total},citations:[ref]};',
	].join('\n'));
	assert.equal(reply.isError, false, reply.content);
	const result = JSON.parse(reply.content) as { result: object; citations: object[]; incomplete?: unknown; toolCalls: number };
	assert.deepEqual(result.result, { count: 37, total: 703 });
	assert.equal(result.toolCalls, 39);
	// 最后一组只有一个文件，单独读取，不计入并发派发数。
	assert.match(reply.content, /"concurrentReads":\{"peak":4,"dispatched":36\}/u);
	assert.equal(result.incomplete, undefined);
	assert.deepEqual(result.citations, [{ path: 'row-37.txt', line: 2, quote: '数值 37' }]);
	assert.equal(context.readFiles.size, 0);
	const bad = await run('for await(const f of tools.TextFiles({pattern:"*.txt",offset:4})){}return 1;');
	assert.ok(bad.isError);
	context.permissions = { ...context.permissions, canCallTool: tool => tool.name !== 'Read' };
	assert.match((await run('return [typeof tools.TextFiles, typeof tools.IntegerStats];')).content, /"undefined","undefined"/u);
});

void test('脚本只汇总唯一且精确的整数字段，报告并列极值、空范围及异常文件', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const run = () => executor.execute({ id: 'summary', name: 'run_code',
		input: { code: 'return await tools.IntegerStats({pattern:"field-*.txt", field:"a.b"});' } }, context);
	assert.match((await run()).content, /"files":0,"matched":0,"complete":false/u);
	const rows = ['a.b：-2', 'a.b = +6', 'a.b 6'];
	for (const [i, text] of rows.entries()) await writeFile(join(cwd, 'field-' + i + '.txt'), text);
	const good = await run();
	assert.equal(good.isError, false, good.content);
	const { result } = JSON.parse(good.content) as { result: { maxFiles: string[] } };
	assert.deepEqual({ ...result, maxFiles: result.maxFiles.sort() }, {
		field: 'a.b', files: 3, matched: 3, complete: true, excluded: 0, exceptions: [], sum: 10,
		min: -2, minFiles: ['field-0.txt'], max: 6, maxFiles: ['field-1.txt', 'field-2.txt'],
	});
	const invalid = ['axb 7\na.bc 3', 'a.b=2\na.b:3', 'a.b 3kg', 'a.b 2.5', 'a.b 9007199254740992'];
	for (const [i, text] of invalid.entries()) await writeFile(join(cwd, 'field-bad' + i + '.txt'), text);
	const partial = await run();
	assert.match(partial.content, /"files":8,"matched":3,"complete":false,"excluded":5/u);
	for (const reason of ['missing', 'duplicate', 'invalid']) assert.match(partial.content, new RegExp(reason, 'u'));
	assert.match(partial.content, /"sum":10/u);
});

void test('结构化脚本自动跨页合并格式，回执独立记录坏行和各页覆盖，输出对象中允许业务 result', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	await mkdir(join(cwd, 'data'));
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'data', name: 'run_code', input: { code } }, { ...context, programmaticConcurrency: 4 });
	for (let i = 0; i < 33; i++) await writeFile(join(cwd, 'data', i + '.csv'), 'item_code,value\n007,' + i);
	await writeFile(join(cwd, 'data', 'more.jsonl'), '{"Item-Code":"008","value":9}\n{bad');
	const reply = await run([
		'const {rows,issues,files}=await tools.Dataset({path:"data"});',
		'const result=rows.filter(r=>tools.field(r.value,"item code")==="007").reduce((n,r)=>n+Number(r.value.value),0);',
		'return {result, errors:issues.map(i=>i.line), n:files.reduce((n,f)=>n+f.rowCount,0)};',
	].join('\n'));
	assert.equal(reply.isError, false, reply.content);
	const data = JSON.parse(reply.content) as { result: unknown; parsed: unknown; toolCalls: number };
	assert.deepEqual(data.result, { result: 528, errors: [2], n: 34 });
	assert.deepEqual(data.parsed, { files: 34, rows: 34, rejected: 1, allListedRead: true });
	assert.equal(data.toolCalls, 36);
	assert.equal(context.readFiles.size, 0);
	const grouped = await run('const {byFormat}=await tools.Dataset({path:"data"});return {index:byFormat,first:byFormat.csv[0].value.item_code}');
	assert.deepEqual((JSON.parse(grouped.content) as { result: unknown }).result, { index: { rowCounts: { csv: 33, jsonl: 1 } }, first: '007' });
	const one = await run('const {rows:[{source,line}]}=await tools.Dataset({paths:["data/0.csv"]}); return {result:1,citations:[{source,line}]};');
	assert.match(one.content, /"quote":"007,0"/u);
	assert.ok((await run('return tools.field({a:0,A:1},"a");')).isError);
	assert.ok((await run('return await tools.Dataset({paths:["data/1.csv","data/1.csv"]});')).isError);
	assert.ok((await run('return await tools.Dataset({});')).isError);
	context.permissions = { ...context.permissions, canCallTool: tool => tool.name !== 'Read' };
	assert.match((await run('return [typeof tools.Dataset, typeof tools.ReadData]')).content, /"undefined","undefined"/u);
});

void test('结构化脚本只看授权行，超长文件和错误引用不能返回完整结果', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	await writeFile(join(cwd, 'range.jsonl'), '{"v":"hidden"}\n{"v":"allowed"}');
	await writeFile(join(cwd, 'long.json'), JSON.stringify({ long: 'x'.repeat(110000) }));
	const refs = [{ path: 'range.jsonl', lines: [2, 2] as [number, number] }];
	context.task.request.refs = refs;
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, refs, () => true, 'auto-review');
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'subset', name: 'run_code', input: { code } }, context);
	const read = 'const {rows}=await tools.Dataset({paths:["range.jsonl"]});';
	const subset = await run(read + 'return rows.map(r=>[r.line,r.value.v]);');
	assert.equal(subset.isError, false, subset.content);
	assert.match(subset.content, /\[\[2,"allowed"\]\]/u);
	assert.doesNotMatch(subset.content, /hidden/u);
	assert.ok((await run(read + 'return {result:1,citations:[{source:rows[0].source,line:1}]}')).isError);
	assert.ok((await run('return await tools.Dataset({paths:["long.json"]});')).isError);
});

void test('结构化脚本按层展开并独立核对数组项数，按格式分组不依赖枚举顺序', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	const run = (code: string) => executor.execute({ id: 'data', name: 'run_code', input: { code } }, context);
	await writeFile(join(cwd, 'labels.tsv'), 'id\tlabel\n01\ta');
	await writeFile(join(cwd, 'first.json'), '{"data":{"nodes":[{"id":"01","edges":[3,4]},{"id":"02","edges":[]}]}}');
	await writeFile(join(cwd, 'second.json'), '{"data":{"nodes":[{"id":"03","edges":[1,2,3]}]}}');
	for (const paths of [['first.json', 'labels.tsv', 'second.json'], ['labels.tsv', 'second.json', 'first.json']]) {
		const start = 'const {byFormat}=await tools.Dataset({paths:' + JSON.stringify(paths) + '});';
		const answer = await run([
			start, 'const nodes=tools.items(byFormat.json,"data","nodes");',
			'const ids=new Set(byFormat.tsv.map(r=>r.value.id));',
			'return [nodes.length, nodes.filter(n=>ids.has(n.id)).length, tools.items(byFormat.json,"data","nodes","edges").length];',
		].join('\n'));
		assert.equal(answer.isError, false, answer.content);
		const data = JSON.parse(answer.content) as { result: unknown; parsed: { arrays: unknown } };
		assert.deepEqual(data.result, [3, 1, 5]);
		assert.deepEqual(data.parsed.arrays, [{ path: '$.data.nodes', items: 3 }, { path: '$.data.nodes[].edges', items: 5 }]);
		assert.ok((await run(start + 'return tools.items(byFormat.json,"missing");')).isError);
	}
});

void test('声明式计算先取齐跨页输入，独立沙箱换序验证，不重复访问宿主工具', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	await mkdir(join(cwd, 'raw'));
	const { executor } = createToolLayer();
	for (let i = 0; i < 34; i++) await writeFile(join(cwd, 'raw', i + '.jsonl'), '{"group":"01","points":' + i + '}\n{bad\n');
	await writeFile(join(cwd, 'raw/map.tsv'), 'group\tname\n01\tNorth');
	const run = (code: string) => executor.execute({ id: 'test', name: 'run_code', input: { source: { path: 'raw' }, code } },
		{ ...context, programmaticConcurrency: 4 });
	const ok = await run([
		'const labels=data.index(data.tables.tsv,"group");',
		'const byKey=data.group(data.tables.jsonl, x=>x.group);',
		'data.assert(data.issues.length===34 && data.files.length===35,"wrong coverage");',
		'data.assert(typeof tools==="undefined" && typeof globalThis.previous==="undefined"); globalThis.previous=1;',
		'return Object.fromEntries([...byKey].map(([k,vs])=>[labels.get(k).name,vs.reduce((s,v)=>s+v.points,0)]));',
	].join('\n'));
	assert.equal(ok.isError, false, ok.content);
	const receipt = JSON.parse(ok.content) as { result: unknown; calculation: unknown; parsed: unknown; toolCalls: number };
	assert.deepEqual(receipt.result, { North: 561 });
	assert.deepEqual(receipt.calculation, { passes: 2, assertions: 2, used: ['index', 'group', 'assert'], orderStable: true });
	assert.deepEqual(receipt.parsed, { files: 35, rows: 35, rejected: 34, allListedRead: true });
	assert.equal(receipt.toolCalls, 37);
	assert.equal(context.readFiles.size, 0);
	const diff = await run('return data.rows[0].path;');
	assert.ok(diff.isError);
	assert.match(diff.content, /reversed file order/u);
	assert.doesNotMatch(diff.content, /\.jsonl|\.tsv/u);
});

void test('声明式计算不把缺失、重复、非有限数、断言失败或权限变化当作可靠结果', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	await writeFile(join(cwd, 'a.csv'), 'g,h\nx,2\nx,4');
	await writeFile(join(cwd, 'b.csv'), 'g,h\ny,6\ny,8');
	const run = (code: string, source: object = { paths: ['a.csv', 'b.csv'] }) =>
		executor.execute({ id: 'test', name: 'run_code', input: { source, code } }, context);
	const single = await run('return data.values.map(v=>v.h);', { paths: ['a.csv'] });
	const missingReturn = await run('({total:data.values.length});');
	assert.equal(missingReturn.isError, true);
	assert.match(missingReturn.content, /explicit return/u);
	assert.doesNotMatch(missingReturn.content, /finite JSON/u);
	// 数字和字符串类型冲突只提供证据，保持 Map 的精确匹配以及缺失返回值。
	for (const [expression, conflict] of [
		['data.group(data.values,"h").get(2) === undefined', true],
		['!data.index(data.values,r=>+r.h).has("2")', true],
		['!data.index(data.values,r=>+r.h).has("02")', false],
		['!data.group(data.values,"h").has("9")', false],
		['data.group([1,"1"],v=>v).size === 2', false],
		['data.group(data.values,r=>+r.h).get(2).length === 1', false],
	] as const) {
		const answer = await run('return ' + expression + ';');
		assert.equal(answer.isError, false, answer.content);
		const receipt = JSON.parse(answer.content) as { result: boolean; calculation: { keyTypeConflict?: boolean } };
		assert.equal(receipt.result, true);
		assert.equal(receipt.calculation.keyTypeConflict ?? false, conflict, expression);
	}
	const ranked = await run('const candidates = data.values.map(r=>({name:r.g,score:+r.h%4,level:+r.h})); return data.select(candidates, c=>-c.score, c=>-c.level, c=>[c.name]);');
	assert.equal(ranked.isError, false, ranked.content);
	const selection = JSON.parse(ranked.content) as { result: unknown; calculation: { priorities: number } };
	assert.deepEqual(selection.result, { items: [{ name: 'y', score: 2, level: 6 }], counts: [2, 1, 1] });
	assert.equal(selection.calculation.priorities, 3);
	const streamed = await run(`
		const keys=[x=>-x.a,x=>x.b,x=>[x.c]];
		const rows=[], pick=data.selector(...keys);
		const empty=pick.finish();
		let seed=13;
		const next=n=>(seed=seed*48271%2147483647)%n;
		for(let i=0;i<100;i++) {
			const row={a:next(4),b:next(3),c:String(next(2)),i};
			rows.push(row);
			pick.add(row);
			if(JSON.stringify(pick.finish())!==JSON.stringify(data.select(rows,...keys))) throw Error('prefix '+i);
		}
		if(false) data.index(rows,"i");
		const values=data.items([{outer:[{list:[{"A B":3}]}]}],"outer","list");
		return [empty,data.field(values[0],"a_b")];
	`);
	assert.equal(streamed.isError, false, streamed.content);
	const online = JSON.parse(streamed.content) as { result: unknown; calculation: { used: string[]; priorities: number } };
	assert.deepEqual(online.result, [{ items: [], counts: [0, 0, 0] }, 3]);
	assert.deepEqual(online.calculation.used, ['field', 'items', 'select', 'selector']);
	assert.equal(online.calculation.priorities, 3);
	const perGroup = await run(`
		const output = [], items = "local";
		assert(items==="local" && typeof globalThis.select==="undefined");
		for(const [key,rows] of group(data.values,"g")) {
			const pick=select(rows,r=>-Number(r.h));
			output.push([key,pick.items[0].h,pick.counts[0]]);
		}
		return output.sort();
	`);
	assert.equal(perGroup.isError, false, perGroup.content);
	assert.deepEqual((JSON.parse(perGroup.content) as { result: unknown }).result, [['x', '4', 1], ['y', '8', 1]]);
	for (const code of ['data.selector()', 'data.selector(x=>x).add(NaN)', 'data.items([{}],"missing")',
		'data.field({A:1,a:2},"a")']) assert.ok((await run(code + ';return 1;')).isError, code);
	const tied = await run('return data.select([["b"],["a","z"],["a"],["a"]], x=>x);');
	assert.deepEqual((JSON.parse(tied.content) as { result: unknown }).result, { items: [['a'], ['a']], counts: [2] });
	for (const code of ['return data.select(data.values);', 'return data.select([1,"1"], x=>x);', 'return data.select(data.values, x=>x.missing);']) {
		assert.ok((await run(code)).isError, code);
	}
	assert.match(single.content, /"calculation":\{"passes":1,"assertions":0\}/u);
	assert.doesNotMatch(single.content, /orderStable/u);
	const invalidCheck = await run('data.assert("nonempty", "missing key");return 1;');
	assert.equal(invalidCheck.isError, true);
	assert.match(invalidCheck.content, /requires a boolean, got string/u);
	const result = await run('return Object.fromEntries([...data.group(data.values,"g")].map(([g,vs])=>[g,vs.map(v=>v.h)]));');
	assert.equal(result.isError, false, result.content);
	assert.deepEqual((JSON.parse(result.content) as { result: unknown }).result, { x: ['2', '4'], y: ['6', '8'] });
	for (const code of ['return {w:0/0};', 'return {a:undefined};', 'return new Map();',
		'data.index(data.values,"g");return 1;', 'data.group(data.values,"missing");return 1;',
		'try{data.assert(false)}catch{} return 1;', 'return data.values.map(v=>v.h);']) {
		assert.ok((await run(code)).isError, code);
	}
	for (const source of [{}, { paths: ['a.csv','a.csv'] }, { path: '.', paths: ['a.csv'] }, { path: ' ' }, { paths: ['none.csv'] }]) {
		assert.ok((await run('return 1;', source)).isError);
	}
	context.permissions = { ...context.permissions, canCallTool: tool => tool.name !== 'Read' };
	assert.ok((await run('return data.values;')).isError);
});

void test('声明式计算拒绝不稳定的单遍依赖和覆盖别名，允许显式业务顺序与可核验出处', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	const { executor } = createToolLayer();
	await writeFile(join(cwd, 'details.csv'), 'id,delta\nx,8');
	await writeFile(join(cwd, 'labels.csv'), 'id,initial\nx,4');
	const paths = ['details.csv', 'labels.csv'];
	const run = (code: string, selected = paths) => executor.execute({ id: 'dependent', name: 'run_code',
		input: { source: { paths: selected }, code } }, context);
	const first = await run('let x=0; for(const r of data.values){ if(r.initial)x=+r.initial; else x+=+r.delta; } return x;');
	assert.equal(first.isError, true);
	assert.match(first.content, /reversed file order/u);
	const script = [
		'const base = data.index(data.values.filter(v=>v.initial),"id");',
		'const detail = data.rows.find(r=>r.value.delta);',
		'const value = +base.get(detail.value.id).initial + +detail.value.delta;',
		'return {result:value,citations:[{source:detail.source,line:detail.line}]};',
	].join('\n');
	for (const order of [paths, paths.slice().reverse()]) {
		const ok = await run(script, order);
		assert.equal(ok.isError, false, ok.content);
		assert.match(ok.content, /"result":12/u);
		assert.match(ok.content, /"quote":"x,8"/u);
		assert.match(ok.content, /"orderStable":true/u);
	}
	assert.ok((await run('return data.values.length;', ['details.csv','./details.csv'])).isError);
});

void test('普通工作区文件留下创建、修改、删除和恢复的逐行差异，私密和超限内容只留操作', async t => {
	const { cwd, context } = await fileToolsFixture(t);
	context.task.request.workspace = { mode: 'directory', path: cwd };
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const changes: import('../../types').FileChangeReceipt[] = [];
	context.recordFileChange = async receipt => { changes.push(receipt); };
	const { executor } = createToolLayer();
	const execute = async (name: string, input: unknown) => {
		const result = await executor.execute({ id: 'op-' + changes.length, name, input }, context);
		assert.equal(result.isError, false, result.content);
		assert.equal(result.noteChange, undefined);
		return result;
	};
	const file = { file_path: 'a.ts' };
	await execute('Write', { ...file, content: 'first\nnext\n' });
	const saved = JSON.parse((await execute('BackupFile', file)).content) as { backup: string };
	await execute('Edit', { ...file, old_string: 'first', new_string: 'changed' });
	await execute('DeleteFile', file);
	await execute('RestoreFile', { ...file, backup_path: saved.backup });
	assert.deepEqual(changes.map(receipt => receipt.diff?.[0]?.lines), [
		['+first\n', '+next\n'], ['-first\n', '+changed\n', ' next\n'], ['-changed\n', '-next\n'], ['+first\n', '+next\n'],
	]);
	await execute('Write', { file_path: '.env', content: 'sensitive-text' });
	await execute('Write', { file_path: 'oversize.txt', content: '过大'.repeat(12_000) });
	assert.equal(changes.length, 6);
	for (const receipt of changes.slice(-2)) {
		assert.equal(receipt.operation, 'created');
		assert.ok(receipt.omittedReason);
		assert.equal(receipt.diff, undefined);
		assert.equal(receipt.change, undefined);
	}
});
