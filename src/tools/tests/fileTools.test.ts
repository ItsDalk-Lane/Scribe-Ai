import assert from 'node:assert/strict';
import fs, { link, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { App, TFile } from 'obsidian';
import type { Message, ModelService, ModelResponse, ToolApproval, ToolContext } from '../../types';
import { contextOf } from '../../orchestration/annotations/locate';
import { createAnnotations } from '../../orchestration/annotations/service';
import { reviewToolApproval } from '../../orchestration/policies/approvalReview';
import { normalizeSettings } from '../../orchestration/settings/defaults';
import { createPermissionPolicy } from '../../orchestration/policies/permissions';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import { createReadDelivery } from '../../runtime/readDelivery';
import { backupTools } from '../backupTools';
import { createToolExecutor } from '../executor';
import { JobOutputRing } from '../external/jobOutput';
import { createToolLayer, createToolRegistry } from '../index';
import { readTools } from '../readTools';
import { searchTools } from '../searchTools';
import { isWithinPath } from '../support/pathUtils';
import { writeTools } from '../writeTools';

async function fileToolsFixture(testContext: TestContext) {
	const directory = await mkdtemp(join(await realpath(tmpdir()), 'scribe-file-tools-'));
	testContext.after(() => rm(directory, { recursive: true, force: true }));
	const cwd = join(directory, 'vault');
	const outside = join(directory, 'outside');
	await Promise.all([mkdir(cwd), mkdir(outside)]);
	const usedVaultApi = new Set<string>();
	const app = { vault: {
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
		evidence: 'PTC-1',
	});
	assert.equal(context.readFiles.size, 0);
	assert.equal((await run('return { result: 1, citations: [{ source: 1, line: 2 }] };')).isError, true);
	assert.match((await run('({ result: 1, citations: [] });')).content, /没有返回值/u);
	assert.match((await run('return "a".repeat(12001);')).content, /输出超过 12 KB/u);
	assert.match((await run('while (true) {}')).content, /执行上限/u);
	await writeFile(join(cwd, 'full.md'), Array.from({ length: 4 }, (_, i) => `第 ${i + 1} 条独立原文，此处只是程序化读取中间结果。`).join('\n'));
	const unfiltered = await run("const read = await tools.Read({file_path:'full.md'}); return read.lines;");
	assert.equal(unfiltered.isError, true);
	assert.match(unfiltered.content, /同一段脚本内完成筛选和汇总/u);
	context.permissions = { ...context.permissions, canCallTool: tool => tool.name !== 'Read' };
	const denied = await run('return { result: Object.keys(tools), citations: [] };');
	assert.equal(denied.isError, false, denied.content);
	assert.doesNotMatch(denied.content, /"Read"/u);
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
	assert.match(payload.operation.reason, /丙组 · 第 4 行/u);
	assert.equal(payload.operation.replacement, edit.new_string);
	assert.match(JSON.stringify(payload.operation.changes), /周五提交复盘/u);
	assert.doesNotMatch(sent[0]!, /无关的存档正文|无关的私人备注|无关的标题评论|乙组/u);
	service.save(comment, '这条评论已经改过');
	await assert.rejects(review(prepared.approval!), /停止|变化/u);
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
	const backup = /备份到 (.+)。/u.exec(approved.content)?.[1];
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
		await assert.rejects(prepare('Read', { file_path: alias }), /链接不能跨越/u);
		await assert.rejects(prepare('Write', { file_path: alias, content: 'bad' }), /链接不能跨越/u);
	}
	context.permissions = await createPermissionPolicy(cwd, context.app.vault.configDir, [], () => true, 'full-access');
	const read = await prepare('Read', { file_path: alias });
	await rm(alias);
	await symlink(other, alias);
	await assert.rejects(async () => read.run(), /位置或状态已变化/u);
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
		await assert.rejects(edit(), /使用 Read/u);
		assert.match(await run('Read', { file_path }), /before/u);
		const before = await readFile(file_path, 'utf8');
		assert.equal((await edit()).approval, undefined);
		// 受保护位置在同一次操作里自动留存当前字节，不再要求先调备份工具。
		const edited = await run('Edit', { file_path, old_string: 'before', new_string: 'after' });
		const backup = /备份到 (.+)。/u.exec(edited)?.[1];
		assert.ok(backup, edited);
		assert.match(backup, /^\.scribe-ai\/conversations\/test\/backups\/test\//u);
		assert.equal(await readFile(join(cwd, backup), 'utf8'), before);
		assert.match(await readFile(file_path, 'utf8'), /after/u);
		const removed = await run('DeleteFile', { file_path });
		assert.match(removed, /备份到/u);
		await assert.rejects(readFile(file_path), { code: 'ENOENT' });
	}
	// 备份工具本身仍可用，返回的路径供恢复使用。
	const bytes = await readFile(external);
	const record = JSON.parse(await run('BackupFile', { file_path: external })) as { backup: string };
	assert.deepEqual(await readFile(join(cwd, record.backup)), bytes);
	if (process.platform !== 'win32') {
		const hardlink = join(outside, 'app-copy.db');
		await link(external, hardlink);
		await assert.rejects(run('DeleteFile', { file_path: external }), /多个硬链接/u);
		await rm(hardlink);
	}
	const removedExternal = await run('DeleteFile', { file_path: external });
	const externalBackup = /备份到 (.+)。/u.exec(removedExternal)?.[1];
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
		await assert.rejects(run('Read', { file_path: file }), /未包含/u);
		await assert.rejects(prepare('Write', { file_path: file, content: 'new' }), /未包含/u);
	}
	assert.match(await run('Read', { file_path: skill }), /sample output/u);
	assert.match(await run('Read', { file_path: own }), /sample output/u);
	assert.match(await run('Read', { file_path: child }), /sample output/u);
	context.subagentId = 'child';
	assert.match(await run('Read', { file_path: child }), /sample output/u);
	await assert.rejects(run('Read', { file_path: own }), /未包含/u);
	if (process.platform !== 'win32') {
		const alias = join(cwd, 'history.jsonl');
		await symlink(conversation, alias);
		await assert.rejects(run('Read', { file_path: alias }), /未包含/u);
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
	assert.match(page, /第 2 行过长/u);
	assert.match(page, /offset=3/u);
	assert.match(await run('Read', { file_path: path, offset: 3, limit: 1 }), /3\t末尾的汇总/u);
	const grep = createToolExecutor(createToolRegistry([searchTools]));
	const search = await grep.execute({ id: 'summary', name: 'Grep', input: { pattern: '汇总', path, output_mode: 'content' } }, context);
	assert.match(search.content, /stdout\.log:3:末尾的汇总/u);
	assert.match(search.content, /跳过 1 行过长/u);
	assert.equal(context.readFiles.has(path), false);
	context.task.request.conversationId = 'another';
	await assert.rejects(run('Read', { file_path: path }), /未包含/u);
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
	await assert.rejects(prepare('Write', { file_path: 'note.md', content: 'test' }), /部分行/);
	context.task.request.refs = [];
	await assert.rejects(run('Read', { file_path: denied }), /未包含/);
	if (process.platform !== 'win32') {
		await symlink(denied, join(cwd, 'link.md'));
		await assert.rejects(run('Read', { file_path: 'link.md' }), /未包含/);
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
	await assert.rejects(prepare('Write', { file_path: external, content: 'new' }), /读取/);
	await run('Read', { file_path: external });
	await assert.rejects(prepare('Edit', { file_path: external, old_string: 'old', new_string: 'new' }), /出现多次/);
	const approved = await prepare('Edit', { file_path: external, old_string: 'old', new_string: 'new', replace_all: true });
	await writeFile(external, 'changed since approval');
	await assert.rejects(async () => approved.run(), /已变化/);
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
	assert.match((await edit()).content, /二进制/u);
	assert.equal(await readFile(file, 'utf8'), 'old');
	context.approve = async () => {
		await writeFile(file, 'changed while waiting');
		return { allow: true, editedContent: 'edited' };
	};
	const conflict = await edit();
	assert.equal(conflict.isError, true);
	assert.match(conflict.content, /已变化/u);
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
		await assert.rejects(async () => conflicting.run(), /正在修改/);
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
	assert.match(result, /第 1 行过长/);
	assert.match(result, /offset=2/);
	assert.match(await run('Read', { file_path: path, offset: 2 }), /2\tsecond line$/);
	await assert.rejects(prepare('Write', { file_path: path, content: 'replacement' }), /读取同一版本的全部内容/);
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
	await assert.rejects(async () => prepared.run(), /审计写入故障/u);
	assert.equal(await readFile(target, 'utf8'), '备份时的内容');
	assert.deepEqual(outcomes, ['restored']);
});
