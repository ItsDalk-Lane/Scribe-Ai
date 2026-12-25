import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createContextBuilder } from '../../orchestration/context/contextBuilder';
import { createReadDelivery } from '../../runtime/readDelivery';
import { createPermissionPolicy } from '../../orchestration/policies/permissions';
import { createRunContext } from '../../orchestration/runContext';
import { connectPlanRun } from '../../orchestration/context/planRun';
import { isMainEntry } from '../../orchestration/storage/taskStore';
import { matchesCommand } from '../support/commandApproval';
import { createConversationStore } from '../../orchestration/storage/conversationStore';
import { scribeDataPaths } from '../../orchestration/storage/paths';
import type { ApprovalRecord, NoteRef, ShellOutputPreview, ToolApproval, ToolContext } from '../../types';
import { createToolLayer, createToolRegistry } from '..';
import { createToolExecutor } from '../executor';
import { assertEnglishTool } from './toolLanguage';
import { hasMacShellSandbox, macShellSandboxArgs } from '../external/macosShellSandbox';
import { JobOutputRing, renderRingRead } from '../external/jobOutput';
import { ShellJobs, FOREGROUND_WAIT_MS } from '../external/shellJobs';
import { captureShellOutput } from '../external/shellOutput';
import { shellTools } from '../external/shellTool';
import { boundToolResult, estimateResultTokens, MAX_INLINE_TOKENS } from '../support/resultSpill';
import { clearSpillFiles, sweepSpillFiles } from '../support/spillCleanup';
import { retainDraftImages, retainedImagePaths } from '../../orchestration/storage/retainedImages';
import { saveCachedImage } from '../support/imageData';

const { registry, executor } = createToolLayer();
const shells = shellTools();
const installedShells = shells.filter((tool) => tool.isAvailable?.() ?? true).map(({ name }) => name);
const available = (name: string) => installedShells.includes(name);
const execute = (ctx: ToolContext, name: string, input: unknown) => executor.execute({ id: name, name, input }, ctx);

async function fixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'scribe-search-shell-')));
	// Windows 上仍在运行的后台命令占着工作目录，等它退出后再删。
	t.after(async () => { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
	const cwd = join(root, 'vault');
	const outside = join(root, 'authorized');
	const denied = join(root, 'unlisted');
	await Promise.all([mkdir(cwd), mkdir(outside), mkdir(denied)]);
	const refs: NoteRef[] = [{ path: outside, kind: 'folder' }];
	const controller = new AbortController();
	const ctx: ToolContext = {
		task: { id: 'test', request: { conversationId: 'test', instruction: 'test', refs }, status: 'running', createdAt: 0, updatedAt: 0 },
		permissions: await createPermissionPolicy(cwd, 'plugin-config', refs),
		app: { vault: { configDir: 'plugin-config', getFileByPath: () => null } } as unknown as ToolContext['app'],
		signal: controller.signal,
		cwd,
		readFiles: new Map(),
		readDelivery: createReadDelivery(),
	};
	return { ctx, controller, outside, denied };
}

void test('main chat and side chat advertise the installed shells while tool calling is enabled', async (t) => {
	const { ctx } = await fixture(t);
	ctx.task.request.instruction = '在终端执行命令。';
	const builder = createContextBuilder(registry);
	const options = { cwd: ctx.cwd, signal: ctx.signal, model: { providerId: 'test', model: 'test' }, observer: {} };
	// 侧聊按自身执行模式判定，和主聊一样可写；只读收紧只发生在计划模式。
	for (const [sideChat, enabled] of [[false, true], [true, true], [false, false], [true, false]] as const) {
		const run = await createRunContext(ctx.task, options, 'plugin-config', () => enabled, sideChat);
		const request = await builder.build(run, [], 100_000);
		const advertised = request.tools.filter(({ name }) => shells.some((shell) => shell.name === name)).map(({ name }) => name);
		assert.deepEqual(advertised, enabled ? installedShells : []);
	}
	const planning = await createRunContext({ ...ctx.task, request: { ...ctx.task.request, intent: 'plan' as const } },
		options, 'plugin-config', () => true, false, 'full-access');
	assert.deepEqual((await builder.build(planning, [], 100_000)).tools
		.filter(({ name }) => shells.some((shell) => shell.name === name)), []);
});

void test('关闭模型工具开关后，三档权限都隐藏全部工具并在执行前拦住调用', async (t) => {
	const { ctx } = await fixture(t);
	const guarded = createToolExecutor(createToolRegistry([() => registry.all().map((tool) => ({
		...tool, prepare: () => assert.fail('禁用的工具不应进入准备或执行阶段'),
	}))]));
	const builder = createContextBuilder(registry);
	const options = { cwd: ctx.cwd, signal: ctx.signal, model: { providerId: 'test', model: 'test' }, observer: {} };
	for (const mode of ['ask', 'auto-review', 'full-access'] as const) {
		const run = await createRunContext(ctx.task, options, ctx.app.vault.configDir, () => false, false, mode);
		assert.deepEqual((await builder.build(run, [], 100_000)).tools, []);
		for (const { name } of registry.all()) {
			const result = await guarded.execute({ id: name, name, input: {} }, { ...ctx, permissions: run.permissions });
			assert.equal(result.isError, true);
			assert.equal(result.content, `Tool not authorized: ${name}`);
		}
	}
});

void test('计划模式沿用配置目录的真实位置，并保留通常可读的笔记', async (t) => {
	const { ctx } = await fixture(t);
	const actual = join(ctx.cwd, 'settings-directory');
	await mkdir(actual);
	await symlink(actual, join(ctx.cwd, ctx.app.vault.configDir), process.platform === 'win32' ? 'junction' : 'dir');
	const task = { ...ctx.task, request: { ...ctx.task.request, intent: 'plan' as const, refs: [{ path: 'settings-directory', kind: 'folder' as const }] } };
	const run = await createRunContext(task, { cwd: ctx.cwd, signal: ctx.signal, model: { providerId: 'test', model: 'test' }, observer: {} },
		ctx.app.vault.configDir, () => true, false, 'full-access');
	assert.equal(run.permissions.canRead(join(actual, 'workspace.json')), false);
	assert.equal(run.permissions.canRead(join(ctx.cwd, ctx.app.vault.configDir, 'workspace.json')), false);
	assert.equal(run.permissions.canRead(join(ctx.cwd, 'notes.md')), true);
});

void test('Windows advertises the PowerShell version it selects, preferring 7 over 5.1', async (t) => {
	const { ctx } = await fixture(t);
	ctx.task.request.instruction = '在终端执行命令。';
	const run = await createRunContext(ctx.task, {
		cwd: ctx.cwd, signal: ctx.signal, model: { providerId: 'test', model: 'test' }, observer: {},
	}, ctx.app.vault.configDir);
	const builder = createContextBuilder(registry);
	const versionHint = async () => {
		const tool = (await builder.build(run, [], 100_000)).tools.find(({ name }) => name === 'PowerShell');
		if (tool) assertEnglishTool(tool);
		return tool?.description;
	};
	const binaries = new Set(['pwsh.exe', 'powershell.exe']);
	const access = fs.accessSync;
	const mock = t.mock.method(fs, 'accessSync', (path: fs.PathLike, mode?: number) => {
		const name = typeof path === 'string' ? basename(path) : '';
		if (name !== 'pwsh.exe' && name !== 'powershell.exe') return access(path, mode);
		if (!binaries.has(name)) throw new Error('解释器未安装');
	});
	const platform = process.platform;
	const originalPaths = { ProgramW6432: process.env.ProgramW6432, SystemRoot: process.env.SystemRoot };
	Object.defineProperty(process, 'platform', { value: 'win32' });
	process.env.ProgramW6432 = ctx.cwd;
	process.env.SystemRoot = ctx.cwd;
	syncBuiltinESMExports();
	try {
		assert.match(await versionHint() ?? '', /\bPowerShell 7\b/u);
		binaries.delete('pwsh.exe');
		assert.match(await versionHint() ?? '', /\bWindows PowerShell 5\.1\b/u);
		binaries.delete('powershell.exe');
		assert.equal(await versionHint(), undefined);
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
		Object.defineProperty(process, 'platform', { value: platform });
		for (const [key, value] of Object.entries(originalPaths)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

void test('Glob and Grep search the vault and authorized external locations', async (t) => {
	const { ctx, outside, denied } = await fixture(t);
	const drafts = join(ctx.cwd, 'drafts');
	await mkdir(drafts);
	await Promise.all([
		writeFile(join(ctx.cwd, 'local.md'), 'first\nScribe match\nLast\n'),
		writeFile(join(drafts, 'unused.txt'), 'draft'),
		writeFile(join(outside, 'external.txt'), 'Scribe match\nScribe match\n'),
		writeFile(join(denied, 'private.md'), 'Scribe match\n'),
	]);
	const files = await execute(ctx, 'Glob', { pattern: '**/*.{md,txt}' });
	assert.equal(files.isError, false);
	assert.ok(files.content.includes('local.md'));
	assert.ok(files.content.includes('drafts/unused.txt'));
	assert.ok(files.content.includes(join(outside, 'external.txt')));
	assert.ok(!files.content.includes('private.md'));
	const content = await execute(ctx, 'Grep', { pattern: 'scribe match', '-i': true, output_mode: 'content', glob: '*.md' });
	assert.equal(content.isError, false);
	assert.match(content.content, /^local\.md:2:Scribe match$/);
	const count = await execute(ctx, 'Grep', { pattern: 'match', path: outside, output_mode: 'count' });
	assert.equal(count.content, `${join(outside, 'external.txt')}:2`);
	assert.equal((await execute(ctx, 'Glob', { pattern: '*', path: denied })).isError, true);
	assert.equal((await execute(ctx, 'Grep', { pattern: '(' })).isError, true);
});

void test('文件搜索保留分页、大小写和零上限语义，参数无效时不进入路径审批', async (t) => {
	const { ctx, denied } = await fixture(t);
	await writeFile(join(ctx.cwd, 'sample.md'), 'Hit\nhit\nhit\n');
	const query = { pattern: '^hit$', output_mode: 'content', '-i': true, '-n': false, head_limit: 0, offset: 1 };
	const page = await execute(ctx, 'Grep', { ...query, intent: '检索' });
	assert.equal(page.content, 'sample.md:hit\nsample.md:hit');
	assert.equal((await execute(ctx, 'Grep', { pattern: 'hit', output_mode: 'count', i: '计数' })).content, 'sample.md:2');
	const calls = [{ id: 'glob', name: 'Glob', input: { path: '.', pattern: '*.md', limit: 1, recursive: false } },
		{ id: 'grep', name: 'Grep', input: { ...query, path: '.' } }];
	const group = await executor.prepareConcurrentGroup!(calls, ctx);
	assert.ok(group);
	const results = await Promise.all(group.map(run => run()));
	assert.equal(results[0]?.content, 'Found 1 file.\nsample.md');
	assert.equal(results[1]?.content, page.content);
	for (const name of ['Glob', 'Grep']) {
		const input = { pattern: name === 'Glob' ? '*.md' : 'hit' };
		const unset = name === 'Glob' ? { type: undefined, recursive: undefined, limit: undefined }
			: { glob: undefined, output_mode: undefined, '-i': undefined, '-n': undefined, head_limit: undefined };
		const legacy = Object.freeze({ ...input, ...unset, offset: undefined, path: undefined });
		const current = await execute(ctx, name, input);
		assert.equal(current.isError, false, current.content);
		assert.equal((await execute(ctx, name, legacy)).content, current.content);
		for (const invalid of [{ offset: null }, { unknown: undefined }, { pattern: undefined }]) {
			assert.equal((await execute(ctx, name, { ...input, ...invalid })).isError, true);
		}
	}

	let approvals = 0;
	ctx.permissions = await createPermissionPolicy(ctx.cwd, ctx.app.vault.configDir, [], () => true, 'auto-review');
	ctx.approve = async () => { approvals++; return false; };
	for (const [name, inputs] of [
		['Glob', [{ type: 'link' }, { limit: 0 }, { limit: 101 }, { recursive: 'true' }, { offset: Number.MAX_SAFE_INTEGER + 1 }]],
		['Grep', [{ output_mode: 'all' }, { head_limit: -1 }, { head_limit: 1.5 }, { '-i': 1 }, { '-n': 'false' }, { offset: '2' }]],
	] as const) {
		for (const input of [...inputs, { pattern: '  ' }, { '<forged>': 'secret' }]) {
			const result = await execute(ctx, name, { pattern: 'hit', path: denied, ...input });
			assert.equal(result.isError, true);
			assert.doesNotMatch(result.content, /secret|forged/u);
		}
	}
	assert.equal(approvals, 0);
});

void test('文本检索默认分页，显式零上限仍受字符预算限制', async (t) => {
	const { ctx } = await fixture(t);
	const input = { pattern: 'hit', path: 'many.txt', output_mode: 'content' };
	const file = join(ctx.cwd, input.path);
	await writeFile(file, 'hit\n'.repeat(251));
	assert.match((await execute(ctx, 'Grep', input)).content, /offset=250/u);
	const unlimited = await execute(ctx, 'Grep', { ...input, head_limit: 0 });
	assert.equal(unlimited.content.split('\n').length, 251);
	assert.match(unlimited.content, /many\.txt:251:hit$/u);
	await writeFile(file, ('hit' + 'x'.repeat(150) + '\n').repeat(251));
	const bounded = await execute(ctx, 'Grep', { ...input, head_limit: 0 });
	assert.ok(bounded.content.length <= 30_000);
	assert.match(bounded.content, /offset=\d+/u);
});

void test('文件搜索遇到库外审批时退出并发，拒绝、撤权和程序化调用均不能越权', async (t) => {
	const { ctx, denied } = await fixture(t);
	await writeFile(join(denied, 'outside.md'), 'outside-marker');
	let enabled = true;
	ctx.permissions = await createPermissionPolicy(ctx.cwd, ctx.app.vault.configDir, [], () => enabled, 'auto-review');
	for (const name of ['Glob', 'Grep']) {
		const input = { pattern: name === 'Glob' ? '*.md' : 'outside-marker', path: denied };
		const calls = [{ id: 'local', name: 'Glob', input: { pattern: '*' } }, { id: 'external', name, input }];
		const approvals: ToolApproval[] = [];
		let decision: 'deny' | 'allow' | 'revoke' = 'deny';
		ctx.approve = async preview => {
			approvals.push(preview);
			if (decision === 'revoke') enabled = false;
			return decision !== 'deny';
		};
		assert.equal(await executor.prepareConcurrentGroup!(calls, ctx), undefined);
		assert.equal((await execute({ ...ctx, programmaticRead: true }, name, input)).isError, true);
		assert.equal(approvals.length, 0);
		assert.match((await execute(ctx, name, input)).content, /did not approve/u);
		decision = 'revoke';
		assert.match((await execute(ctx, name, input)).content, /not authorized/u);
		enabled = true;
		decision = 'allow';
		const result = await execute(ctx, name, input);
		assert.equal(result.isError, false, result.content);
		assert.match(result.content, /outside\.md/u);
		assert.equal(approvals.length, 3);
		for (const approval of approvals) {
			assert.equal(approval.kind, 'access');
			assert.equal(approval.target, denied);
			assert.ok(approval.reason?.includes(input.pattern));
		}
	}
});

void test('Bash uses the vault by default and runs the exact approved command in an outside directory', { skip: !available('Bash') }, async (t) => {
	const { ctx, outside, denied } = await fixture(t);
	const command = "printf 'scribe verified' > marker.txt";
	const approvals: ToolApproval[] = [];
	ctx.approve = async (approval) => {
		approvals.push(approval);
		return approvals.length !== 1;
	};
	const refused = await execute(ctx, 'Bash', { command });
	assert.equal(refused.isError, true);
	assert.equal(refused.content, 'The user did not approve this operation.');
	assert.equal(refused.shellStatus, undefined);
	await assert.rejects(readFile(join(ctx.cwd, 'marker.txt')), { code: 'ENOENT' });
	const result = await execute(ctx, 'Bash', { command });
	assert.equal(result.isError, false);
	assert.equal(result.shellStatus, 'success');
	assert.equal(await readFile(join(ctx.cwd, 'marker.txt'), 'utf8'), 'scribe verified');
	assert.equal((await execute(ctx, 'Bash', { command, cwd: outside })).isError, false);
	assert.equal(await readFile(join(outside, 'marker.txt'), 'utf8'), 'scribe verified');
	const folder = fs.statSync(outside);
	assert.ok(approvals[2]?.commandScope?.binary);
	assert.deepEqual(approvals[2], { title: 'Bash', kind: 'shell', target: outside, after: command, humanRequired: true,
		commandScope: { shell: 'Bash', binary: approvals[2].commandScope.binary, sandbox: 'unrestricted',
			directoryId: JSON.stringify([folder.dev, folder.ino]), timeout: 120000, background: false },
		effects: ['subprocess', 'outside-vault', 'network'], reason: 'This command requests external files or network access.' });
	assert.equal((await execute(ctx, 'Bash', { command, cwd: denied })).isError, true);
	assert.equal((await execute(ctx, 'Bash', { command: 'echo text\u202E' })).isError, true);
	assert.equal(approvals.length, 3);
});

void test('配置受限终端前会重新核对插件私有目录和技能目录', async (t) => {
	const { ctx } = await fixture(t);
	const data = scribeDataPaths(ctx.cwd);
	await writeFile(data.root, '');
	await assert.rejects(macShellSandboxArgs(ctx), /Plugin data directory moved/u);
	await rm(data.root);
	await mkdir(data.root);
	await writeFile(data.skills, '');
	await assert.rejects(macShellSandboxArgs(ctx), /Plugin data directory moved/u);
});

void test('macOS Bash restricts vault commands until a single escalation is approved in every mode', {
	skip: !available('Bash') || !hasMacShellSandbox(),
}, async (t) => {
	const { ctx, denied } = await fixture(t);
	const config = join(ctx.cwd, 'plugin-config');
	const data = scribeDataPaths(ctx.cwd);
	const secret = join(denied, 'outside.txt');
	await Promise.all([mkdir(config), mkdir(data.cache, { recursive: true }), mkdir(data.skills, { recursive: true }),
		mkdir(data.memory, { recursive: true }), mkdir(join(ctx.cwd, 'drafts'))]);
	await Promise.all([
		writeFile(secret, 'private'),
		writeFile(join(config, 'private.txt'), 'config'),
		writeFile(join(ctx.cwd, 'lines.txt'), 'first\nsecond\n'),
		writeFile(data.settings, '{}'),
		writeFile(join(data.cache, 'private.txt'), 'cache'),
		writeFile(join(data.memory, 'private.txt'), 'memory'),
		writeFile(join(data.skills, 'example.md'), 'available skill'),
	]);
	ctx.task.request.refs.push({ path: 'lines.txt', lines: [1, 1] });
	await symlink(secret, join(ctx.cwd, 'link.txt'));
	const server = createServer((socket) => { socket.end(); });
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	t.after(() => { server.close(); });
	const address = server.address();
	assert.ok(address && typeof address === 'object');
	const connect = `< /dev/tcp/127.0.0.1/${address.port}`;

	const baseline = await createPermissionPolicy(ctx.cwd, 'plugin-config', ctx.task.request.refs);
	const approvals: ToolApproval[] = [];
	let approved = false;
	ctx.approve = async (approval) => {
		approvals.push(approval);
		return approved;
	};
	ctx.permissions = { ...baseline, executionMode: 'ask', canRequestPath: (path) => path === denied };
	const write = 'printf work > note.md';
	assert.equal((await execute(ctx, 'Bash', { command: write })).isError, true);
	await assert.rejects(readFile(join(ctx.cwd, 'note.md')), { code: 'ENOENT' });
	for (const command of ['cat link.txt', 'printf changed > link.txt', 'cat plugin-config/private.txt', 'cat lines.txt',
		'cat .scribe-ai/settings.json', 'cat .scribe-ai/cache/private.txt', 'cat .scribe-ai/memory/private.txt',
		'printf changed > .scribe-ai/state.json', connect]) {
		assert.equal((await execute(ctx, 'Bash', { command })).isError, true, command);
	}
	assert.match((await execute(ctx, 'Bash', { command: 'cat .scribe-ai/skills/example.md' })).content, /available skill/);
	assert.equal(await readFile(secret, 'utf8'), 'private');
	assert.equal(approvals.length, 0);
	assert.equal((await execute(ctx, 'Bash', { command: connect, elevated: true })).isError, true);
	assert.equal(approvals[0]?.after, connect);

	approved = true;
	ctx.permissions = { ...ctx.permissions, executionMode: 'auto-review' };
	const outside = await execute(ctx, 'Bash', { command: 'cat outside.txt', cwd: denied });
	assert.equal(outside.isError, false, outside.content);
	assert.match(outside.content, /private/);
	assert.equal(approvals[1]?.target, denied);
	const local = await execute(ctx, 'Bash', { command: write, vault_write: true });
	assert.equal(local.isError, false, local.content);
	assert.equal(await readFile(join(ctx.cwd, 'note.md'), 'utf8'), 'work');
	assert.equal(approvals[2]?.kind, 'vault-shell');
	assert.equal(approvals[2]?.commandScope?.sandbox, 'vault-write');
	assert.equal(approvals[2]?.humanRequired, undefined);
	assert.equal((await execute(ctx, 'Bash', { command: 'printf changed > AGENTS.md', vault_write: true })).isError, true);
	await assert.rejects(readFile(join(ctx.cwd, 'AGENTS.md')), { code: 'ENOENT' });
	assert.equal((await execute(ctx, 'Bash', { command: 'printf changed > drafts/AGENTS.md', vault_write: true })).isError, true);
	await assert.rejects(readFile(join(ctx.cwd, 'drafts', 'AGENTS.md')), { code: 'ENOENT' });

	assert.equal(approvals.length, 5);
});

void test('full access bypasses the native sandbox with no per-command approval', { skip: !available('Bash') }, async (t) => {
	const { ctx, outside } = await fixture(t);
	ctx.permissions = await createPermissionPolicy(ctx.cwd, ctx.app.vault.configDir, [], undefined, 'full-access');
	ctx.approve = async () => assert.fail('full access should run directly');
	const result = await execute(ctx, 'Bash', { command: 'printf allowed > direct.txt', cwd: outside });
	assert.equal(result.isError, false, result.content);
	assert.equal(await readFile(join(outside, 'direct.txt'), 'utf8'), 'allowed');
	const write = { command: 'printf local > unsandboxed.txt' };
	assert.equal((await execute(ctx, 'Bash', write)).isError, false);
	assert.equal(await readFile(join(ctx.cwd, 'unsandboxed.txt'), 'utf8'), 'local');
	assert.equal((await execute(ctx, 'Bash', { ...write, vault_write: true })).isError, false);
});

void test('Bash without a native vault boundary requires approval before running', {
	skip: process.platform !== 'linux' && (!available('Bash') || hasMacShellSandbox()),
}, async (t) => {
	assert.ok(available('Bash'), 'The Bash approval test requires Bash on Linux.');
	const { ctx } = await fixture(t);
	ctx.permissions = { ...ctx.permissions, executionMode: 'ask' };
	const approvals: ToolApproval[] = [];
	ctx.approve = async (approval) => {
		approvals.push(approval);
		return false;
	};
	const result = await execute(ctx, 'Bash', { command: 'printf work > note.md' });
	assert.equal(result.isError, true);
	assert.match(approvals[0]?.reason ?? '', /cannot restrict/);
	assert.equal(approvals[0]?.humanRequired, true);
	await assert.rejects(readFile(join(ctx.cwd, 'note.md')), { code: 'ENOENT' });
});

void test('stopping Bash terminates a running command', { skip: !available('Bash') }, async (t) => {
	const { ctx, controller } = await fixture(t);
	ctx.approve = async () => true;
	const command = "printf '停止前的诊断\\n' >&2; printf started > started.txt; sleep 30; printf finished > finished.txt";
	const running = execute(ctx, 'Bash', { command });
	try {
		const deadline = Date.now() + 3_000;
		while (true) {
			const marker = await readFile(join(ctx.cwd, 'started.txt'), 'utf8').catch(() => '');
			if (marker === 'started') break;
			assert.ok(Date.now() < deadline, 'Bash did not start');
			await setTimeout(25);
		}
	} finally {
		controller.abort();
	}
	const result = await running;
	assert.equal(result.isError, true);
	assert.equal(result.shellStatus, 'stopped');
	assert.match(result.content, /Command stopped/);
	assert.match(result.content, /停止前的诊断/);
	await assert.rejects(readFile(join(ctx.cwd, 'finished.txt')), { code: 'ENOENT' });
});

void test('PowerShell reports both live streams and returns the approved command result', { skip: !available('PowerShell') }, async (t) => {
	const { ctx, outside } = await fixture(t);
	ctx.approve = async () => true;
	let report!: (output: ShellOutputPreview) => void;
	const reported = new Promise<ShellOutputPreview>((resolve) => { report = resolve; });
	ctx.onShellOutput = (output) => { if (output.stdout && output.stderr) report(output); };
	const command = "[Console]::WriteLine((Get-Location).ProviderPath); [Console]::Error.WriteLine('等候中的错误输出'); "
		+ "while (-not (Test-Path 'preview-seen.txt')) { Start-Sleep -Milliseconds 25 }";
	const running = execute(ctx, 'PowerShell', { command, cwd: outside, timeout: 10_000 });
	const preview = await Promise.race([reported, running.then(() => undefined)]);
	if (preview) await writeFile(join(outside, 'preview-seen.txt'), '');
	const result = await running;
	assert.ok(preview, result.content);
	assert.ok(preview.stdout.includes(outside));
	assert.equal(preview.stderr, '等候中的错误输出');
	assert.equal(result.isError, false, result.content);
	assert.equal(result.shellStatus, 'success');
	assert.ok(result.content.includes(outside), result.content);
});

void test('shell previews batch bursts and cancel pending updates when the command finishes', (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const reports: ShellOutputPreview[] = [];
	const output = captureShellOutput((preview) => reports.push(preview));
	for (let line = 1; line <= 10; line++) output.addStdout(Buffer.from(`第 ${line} 行\r\n`));
	const error = Buffer.from('报错');
	output.addStderr(error.subarray(0, 4));
	t.mock.timers.tick(249);
	assert.deepEqual(reports, []);
	t.mock.timers.tick(1);
	assert.deepEqual(reports, [{ stdout: '第 8 行\n第 9 行\n第 10 行', stderr: '报' }]);
	output.addStderr(error.subarray(4));
	output.stopReporting();
	t.mock.timers.tick(250);
	assert.equal(reports.length, 1);
	assert.equal(output.text().stderr, '报错');
});

void test('model tool results keep a 12,500-token preview and a full copy under the conversation cache', async (t) => {
	const { ctx } = await fixture(t);
	const cacheDirectory = scribeDataPaths(ctx.cwd).cache;
	const location = { cacheDirectory, conversationId: 'test', subagentId: 'worker-one' };
	const text = `开头\n${'界'.repeat(60_000)}\n末尾`;
	assert.ok(estimateResultTokens(text) > MAX_INLINE_TOKENS);
	const bounded = boundToolResult(text, 'Bash', location);
	const result = bounded.content;
	// 外置位置与原始字节数现在是结构化事实，不再只藏在提示文字里。
	assert.equal(bounded.spill?.totalBytes, Buffer.byteLength(text, 'utf8'));
	assert.ok(bounded.spill?.path);
	assert.equal(bounded.spill?.path, /Full result: (.+?)\. Use Read/.exec(result)?.[1]);
	assert.match(result, /开头/);
	assert.match(result, /末尾/);
	assert.match(result, /Full result/);
	assert.ok(estimateResultTokens(result) <= MAX_INLINE_TOKENS);
	const path = /Full result: (.+?)\. Use Read/.exec(result)?.[1];
	assert.ok(path);
	assert.ok(path.startsWith(join(cacheDirectory, 'test', 'worker-one', 'scribe-ai-tools-')));
	assert.equal(basename(path), 'result.txt');
	assert.equal(fs.readFileSync(path, 'utf8'), text);
	assert.equal(boundToolResult('short', 'Bash').content, 'short');
	assert.equal(boundToolResult(text, 'read', location).content, text);
	assert.equal(boundToolResult(text, 'Bash', { ...location, conversationId: '../outside' }).content, text);
});

void test('the executor saves the complete tool result even when a tool has a shorter preview limit', async (t) => {
	const { ctx } = await fixture(t);
	const cacheDirectory = scribeDataPaths(ctx.cwd).cache;
	const text = '开头\n' + '长正文'.repeat(30_000) + '\n末尾';
	const output = createToolExecutor(createToolRegistry([() => [{
		name: 'Fixture', description: 'Fixture', inputSchema: {}, isReadOnly: true, effects: [], maxResultSizeChars: 800,
		prepare: () => ({ run: () => text }),
	}]]), cacheDirectory);
	const result = await output.execute({ name: 'Fixture', id: 'large', input: {} }, ctx);
	assert.equal(result.isError, false);
	assert.ok(result.content.length <= 800);
	assert.match(result.content, /开头[\s\S]*末尾/);
	const path = /Full result: (.+?)\. Use Read/.exec(result.content)?.[1];
	assert.ok(path);
	assert.equal(await readFile(path, 'utf8'), text);
	const blocked = await output.execute({ name: 'Fixture', id: 'bad-cache', input: {} },
		{ ...ctx, task: { ...ctx.task, request: { ...ctx.task.request, conversationId: '../invalid' } } });
	assert.match(blocked.content, /Full output could not be saved/);
	assert.ok(blocked.content.length <= 800);
});

void test('spill cleanup removes files older than the retention period and prunes empty roots', async (t) => {
	const base = await mkdtemp(join(tmpdir(), 'scribe-spill-check-'));
	t.after(() => rm(base, { recursive: true, force: true }));
	const root = await mkdtemp(join(base, 'scribe-ai-tools-'));
	const oldPath = join(root, 'old.txt');
	const freshPath = join(root, 'fresh.txt');
	await Promise.all([writeFile(oldPath, 'old'), writeFile(freshPath, 'fresh')]);
	const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
	await utimes(oldPath, old, old);
	await sweepSpillFiles({ baseDir: base, now: Date.now(), cleanupPeriodDays: 0 });
	assert.equal(fs.existsSync(oldPath), true);
	await sweepSpillFiles({ baseDir: base, now: Date.now(), cleanupPeriodDays: 30 });
	assert.equal(fs.existsSync(oldPath), false);
	assert.equal(fs.existsSync(freshPath), true);
	await rm(freshPath);
	await sweepSpillFiles({ baseDir: base, now: Date.now(), cleanupPeriodDays: 30 });
	assert.equal(fs.existsSync(root), false);
});

void test('startup removes expired cache outputs for this vault and leaves fresh files and other vaults alone', async (t) => {
	const { ctx, outside } = await fixture(t);
	const cacheDirectory = scribeDataPaths(ctx.cwd).cache;
	const text = '完整工具返回内容'.repeat(10_000);
	const save = (directory: string, conversationId: string) => {
		const path = /Full result: (.+?)\. Use Read/.exec(boundToolResult(text, 'Grep', { cacheDirectory: directory, conversationId }).content)?.[1];
		assert.ok(path);
		return path;
	};
	const old = save(cacheDirectory, 'old');
	const fresh = save(cacheDirectory, 'new');
	const other = save(scribeDataPaths(outside).cache, 'other');
	const past = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
	await Promise.all([utimes(old, past, past), utimes(other, past, past)]);
	const options = { cacheDirectory, baseDir: join(ctx.cwd, 'empty-legacy'), now: Date.now() };
	await sweepSpillFiles({ ...options, cleanupPeriodDays: 0 });
	assert.equal(fs.existsSync(old), true);
	await sweepSpillFiles(options);
	assert.equal(fs.existsSync(join(cacheDirectory, 'old')), false);
	assert.equal(fs.existsSync(fresh), true);
	assert.equal(fs.existsSync(other), true);
});

void test('排队、待续做、分支和草稿中的图片跨清理保留，删除最后一段引用时清除原图', async (t) => {
	const { ctx } = await fixture(t);
	const { conversations, cache } = scribeDataPaths(ctx.cwd);
	const store = createConversationStore(conversations, undefined, cache);
	const image = (conversationId: string) => saveCachedImage(ctx.cwd, { cacheDirectory: cache, conversationId },
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), 'screenshot');
	const screenshot = await image('first'), queued = await image('queue'), draft = await image('unsent'), unused = await image('unused');
	const ref = (path: string): NoteRef => ({ kind: 'file', path, pastedImage: true });
	const start = { type: 'start' as const, task: { id: 'run', status: 'pending' as const, createdAt: 1, updatedAt: 1,
		request: { conversationId: 'first', instruction: '查看附图', refs: [ref(screenshot)] } }, model: { providerId: 'test', model: 'test' } };
	await store.append('first', [start]);
	await store.enqueue('queue', { id: 'q', request: { conversationId: 'queue', instruction: '查看排队截图', refs: [ref(queued)] } });
	const fork = await store.fork('first', 'run');
	const release = retainDraftImages(store, 'unsent', [ref(draft)]);
	t.after(release);
	const keep = () => retainedImagePaths(store);
	const exists = (path: string) => fs.existsSync(join(ctx.cwd, path));
	const old = new Date(Date.now() - 40 * 86_400_000);
	for (const path of [screenshot, queued, draft, unused]) await utimes(join(ctx.cwd, path), old, old);
	await sweepSpillFiles({ baseDir: join(ctx.cwd, 'no-legacy'), cacheDirectory: cache }, keep);
	assert.deepEqual([screenshot, queued, draft, unused].map(exists), [true, true, true, false]);
	await clearSpillFiles(cache, keep);
	assert.deepEqual([screenshot, queued, draft].map(exists), [true, true, true]);
	await store.delete('first');
	assert.equal(exists(screenshot), true);
	await store.delete(fork.id);
	assert.equal(exists(screenshot), false);
	await store.delete('queue');
	assert.equal(exists(queued), false);
	release();
	await clearSpillFiles(cache, keep);
	assert.equal(exists(draft), false);
});

void test('background reads preserve split UTF-8, skip consumed bytes and mark gaps', () => {
	const output = captureShellOutput();
	const cursor = { stdout: 0, stderr: 0 };
	const tail = Buffer.from('新🙂');
	output.addStdout(tail.subarray(0, 5));
	assert.equal(output.readSince(cursor, false).stdout, '新');
	output.addStdout(tail.subarray(5));
	assert.equal(output.readSince(cursor, false).stdout, '🙂');
	assert.equal(output.readSince(cursor, false).stdout, '');
	output.addStdout(Buffer.from('界'.repeat(6_000) + '\n末尾'));
	const next = output.readSince(cursor, false).stdout;
	assert.match(next, /^界+\n… \(\d+ bytes of new output omitted\)\n[\s\S]*末尾$/u);
	assert.doesNotMatch(next, /�/u);
	assert.equal(output.readSince(cursor, true).stdout, '');
});

void test('job output keeps a 256 KiB live window, 16 KiB settled tail and the full spill file', async (t) => {
	const { ctx } = await fixture(t);
	const cacheDirectory = scribeDataPaths(ctx.cwd).cache;
	const ring = new JobOutputRing({ cacheDirectory, conversationId: 'job-fixture' });
	t.after(() => ring.dispose());
	const total = 300_000;
	ring.appendText('stdout', 'a'.repeat(total));
	const live = ring.text().stdout;
	assert.match(live, /earlier output discarded/);
	assert.ok(Buffer.byteLength(live, 'utf8') <= 262_144 + 40);
	const read = ring.readFrom({ stdout: 0, stderr: 0 }).stdout;
	assert.equal(read.lossy, true);
	assert.match(renderRingRead(read), /\d+ bytes of new output omitted/);
	assert.ok(Buffer.byteLength(read.text, 'utf8') <= 262_144);
	const paths = ring.paths();
	assert.ok(paths[0]);
	assert.equal(fs.statSync(paths[0]).size, total);
	ring.end();
	ring.trimSettled({ stdout: 0, stderr: 0 });
	assert.ok(Buffer.byteLength(ring.text().stdout, 'utf8') > 16_384);
	ring.trimSettled({ stdout: total, stderr: 0 });
	assert.ok(Buffer.byteLength(ring.text().stdout, 'utf8') <= 16_384 + 40);
	const spill = ring.paths()[0];
	assert.ok(spill);
	assert.ok(spill.startsWith(join(cacheDirectory, 'job-fixture', 'root', 'scribe-ai-shell-')));
	assert.equal(basename(spill), 'stdout.log');
	ring.dispose();
	assert.equal(fs.existsSync(spill), true);
});

void test('external output preserves every byte beyond the previous 64 MiB threshold', async (t) => {
	const { ctx } = await fixture(t);
	const ring = new JobOutputRing({ cacheDirectory: scribeDataPaths(ctx.cwd).conversations, conversationId: 'big-output' });
	t.after(() => ring.dispose());
	const block = Buffer.alloc(1024 * 1024, 'x');
	for (let index = 0; index < 65; index++) ring.appendBytes('stdout', block);
	ring.end();
	const file = ring.paths()[0];
	assert.ok(file);
	assert.equal(fs.statSync(file).size, 65 * block.length);
	assert.deepEqual(ring.losses(), []);
});


void test('background commands ignore the call timeout and keep running until stopped', { skip: !available('Bash') }, async (t) => {
	const { ctx, controller } = await fixture(t);
	const { executor: jobsExecutor, shellJobs } = createToolLayer();
	t.after(() => shellJobs.dispose());
	ctx.approve = async () => true;
	const result = await jobsExecutor.execute({ id: 'start', name: 'Bash', input: {
		command: 'sleep 30', run_in_background: true, timeout: 150,
	} }, ctx);
	assert.equal(result.isError, false, result.content);
	controller.abort();
	const owner = ctx.task.request.conversationId;
	const started = shellJobs.list(owner)[0];
	assert.ok(started);
	// The process timeout uses the real platform clock; fake timers cannot prove it did not fire.
	await setTimeout(500);
	assert.equal(shellJobs.get(owner, started.id)?.status, 'running');
	await shellJobs.stop(owner, started.id);
	assert.equal(shellJobs.get(owner, started.id)?.status, 'stopped');
});

void test('subagent shell jobs have isolated access and stop scopes, including saved output', { skip: !available('Bash') }, async (t) => {
	const { ctx } = await fixture(t);
	const conversationId = ctx.task.request.conversationId;
	const directory = join(ctx.cwd, 'conversations');
	const store = createConversationStore(directory);
	await store.append(conversationId, [{ type: 'start', task: ctx.task, model: { providerId: 'test', model: 'test' } }]);
	const permissions = await createPermissionPolicy(ctx.cwd, ctx.app.vault.configDir, [], () => true, 'full-access');
	const main: ToolContext = {
		...ctx, permissions,
		async approve() { return assert.fail('Full access should launch directly'); },
	};
	const first = { ...main, subagentId: 'worker-one' };
	const second = { ...main, subagentId: 'worker-two' };
	const layer = createToolLayer(store.shellJobHistory);
	const { shellJobs: jobs } = layer;
	t.after(() => jobs.dispose());
	const run = (context: ToolContext, name: string, input: unknown, current = layer) => current.executor.execute({ id: name, name, input }, context);
	for (const child of [first, second]) {
		const launched = await run(child, 'Bash', { command: "printf '子任务内容\\n'; sleep 30", run_in_background: true });
		assert.equal(launched.isError, false, launched.content);
	}
	const [job, sibling] = jobs.list(conversationId);
	assert.equal(job?.subagentId, first.subagentId);
	assert.equal(sibling?.subagentId, second.subagentId);
	assert.ok(job && sibling);
	const input = { job_id: job.id };
	assert.equal((await run(second, 'ShellJobOutput', input)).isError, true);
	assert.equal((await run(second, 'ShellJobStop', input)).isError, true);
	const deadline = Date.now() + 4_000;
	while (!jobs.outputSnapshot(conversationId, job.id)?.includes('子任务内容') && Date.now() < deadline) await setTimeout(20);
	assert.match((await run(main, 'ShellJobOutput', input)).content, /子任务内容/u);
	assert.match((await run(first, 'ShellJobOutput', input)).content, /子任务内容/u);

	await jobs.stopSubagents(conversationId, new Set([first.subagentId]));
	assert.equal(jobs.get(conversationId, job.id)?.status, 'stopped');
	assert.equal(jobs.get(conversationId, sibling.id)?.status, 'running');
	assert.equal((await run(main, 'ShellJobStop', { job_id: sibling.id })).isError, false);
	await jobs.dispose();
	const reopened = createToolLayer(createConversationStore(directory).shellJobHistory);
	t.after(() => reopened.shellJobs.dispose());
	assert.match((await run(first, 'ShellJobOutput', input, reopened)).content, /子任务内容/u);
	assert.equal((await run(second, 'ShellJobOutput', input, reopened)).isError, true);
});

void test('background commands accept a ten-minute wait argument and reject longer ones', { skip: !available('Bash') }, async (t) => {
	const { ctx } = await fixture(t);
	const { executor, shellJobs } = createToolLayer();
	t.after(() => shellJobs.dispose());
	ctx.approve = async () => true;
	const accepted = await executor.execute({ id: 'accepted', name: 'Bash', input: {
		command: 'printf accepted', run_in_background: true, timeout: 600_000,
	} }, ctx);
	assert.equal(accepted.isError, false, accepted.content);
	const rejected = await executor.execute({ id: 'rejected', name: 'Bash', input: {
		command: 'printf rejected', run_in_background: true, timeout: 600_001,
	} }, ctx);
	assert.equal(rejected.isError, true);
	assert.match(rejected.content, /600000/);
});

void test('PowerShell background results and their read state survive reopening', { skip: !available('PowerShell') }, async (t) => {
	const { ctx } = await fixture(t);
	const owner = ctx.task.request.conversationId;
	const directory = join(ctx.cwd, 'conversations');
	const store = createConversationStore(directory);
	await store.append(owner, [{ type: 'start', task: ctx.task, model: { providerId: 'test', model: 'test' } }]);
	const { executor: jobsExecutor, shellJobs } = createToolLayer(store.shellJobHistory);
	t.after(() => shellJobs.dispose());
	ctx.approve = async (approval) => {
		assert.equal(approval.background, true);
		return true;
	};
	const command = "while (-not (Test-Path 'allow-exit.txt')) { Start-Sleep -Milliseconds 25 }; "
		+ "[Console]::WriteLine('最终输出'); [Console]::Error.WriteLine('最后诊断'); exit 3";
	const result = await jobsExecutor.execute({ id: 'start', name: 'PowerShell', input: {
		command, run_in_background: true, timeout: 15_000,
	} }, ctx);
	assert.equal(result.isError, false, result.content);
	const started = shellJobs.list(owner)[0];
	assert.ok(started && result.content.includes(started.id));
	assert.equal(started.status, 'running');
	await writeFile(join(ctx.cwd, 'allow-exit.txt'), '');
	const deadline = Date.now() + 10_000;
	while (shellJobs.get(owner, started.id)?.status === 'running' && Date.now() < deadline) await setTimeout(25);
	const job = shellJobs.get(owner, started.id);
	assert.equal(job?.status, 'failed', job?.content);
	assert.match(job?.content ?? '', /exit status 3[\s\S]*最终输出[\s\S]*最后诊断/);
	assert.deepEqual(shellJobs.listUnread(owner), [{ id: started.id, status: 'failed' }]);
	await shellJobs.dispose();
	const reopen = () => new ShellJobs(createConversationStore(directory).shellJobHistory);
	const reopened = reopen();
	t.after(() => reopened.dispose());
	assert.deepEqual(reopened.list(owner), []);
	assert.deepEqual(await reopened.listSaved(owner), [{ ...job, unread: true }]);
	assert.deepEqual(reopened.listUnread(owner), [{ id: started.id, status: 'failed' }]);
	await reopened.markRead(owner, started.id);
	assert.deepEqual(reopened.listUnread(owner), []);
	await reopened.dispose();
	const reopenedAgain = reopen();
	t.after(() => reopenedAgain.dispose());
	await reopenedAgain.listSaved(owner);
	assert.deepEqual(reopenedAgain.listUnread(owner), []);
	assert.equal((await reopenedAgain.getSaved(owner, started.id))?.content, job.content);
});

void test('PowerShell hands off its running process and collected output', {
	skip: !available('PowerShell'), timeout: 15_000,
}, async (t) => {
	const { ctx, controller } = await fixture(t);
	const { executor: jobsExecutor, shellJobs } = createToolLayer();
	t.after(async () => {
		controller.abort();
		await shellJobs.dispose();
	});
	let approvals = 0;
	ctx.approve = async (approval) => {
		approvals++;
		assert.equal(approval.background, undefined);
		return true;
	};
	const delay = setTimeout;
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const command = "Add-Content -LiteralPath 'launches.txt' -Value $PID; [Console]::WriteLine('前台输出'); "
		+ "[Console]::Error.WriteLine('前台诊断'); while (-not (Test-Path 'allow-exit.txt')) { Start-Sleep -Milliseconds 25 }; "
		+ "[Console]::WriteLine('后台输出')";
	const running = jobsExecutor.execute({ id: 'start', name: 'PowerShell', input: { command, timeout: 20_000 } }, ctx);
	const marker = join(ctx.cwd, 'launches.txt');
	const deadline = Date.now() + 10_000;
	let pid = '';
	while (!(pid = (await readFile(marker, 'utf8').catch(() => '')).trim())) {
		assert.ok(Date.now() < deadline, 'PowerShell did not start');
		await delay(25);
	}
	t.mock.timers.tick(FOREGROUND_WAIT_MS);
	const receipt = await running;
	assert.equal(receipt.isError, false, receipt.content);
	const owner = ctx.task.request.conversationId;
	const job = shellJobs.list(owner)[0];
	assert.ok(job && receipt.content.includes(job.id));
	controller.abort();
	await writeFile(join(ctx.cwd, 'allow-exit.txt'), '');
	while (shellJobs.get(owner, job.id)?.status === 'running') {
		assert.ok(Date.now() < deadline, 'PowerShell did not finish in the background');
		await delay(25);
	}
	assert.equal(shellJobs.get(owner, job.id)?.status, 'success');
	const output = shellJobs.read(owner, job.id);
	assert.match(output?.stdout ?? '', /前台输出[\s\S]*后台输出/u);
	assert.match(output?.stderr ?? '', /前台诊断/u);
	assert.equal((await readFile(marker, 'utf8')).trim(), pid);
	assert.equal(approvals, 1);
});

void test('unread results remain available after other chats fill the live cache', async (t) => {
	const { ctx } = await fixture(t);
	const store = createConversationStore(join(ctx.cwd, 'conversations'));
	const owner = ctx.task.request.conversationId;
	const other = 'other-chat';
	const model = { providerId: 'test', model: 'test' };
	for (const conversationId of [owner, other]) {
		await store.append(conversationId, [{
			type: 'start', task: { ...ctx.task, request: { ...ctx.task.request, conversationId } }, model,
		}]);
	}
	const jobs = new ShellJobs(store.shellJobHistory);
	t.after(() => jobs.dispose());
	const finish = async (conversationId: string) => {
		const output = captureShellOutput();
		const command = `echo ${conversationId}`;
		const id = jobs.start(conversationId, 'Bash', output,
			() => Promise.resolve({ content: '已结束', shellStatus: 'success', exitCode: 0 }), command);
		output.addStdout(Buffer.from('保留输出\n'));
		await jobs.stop(conversationId, id);
		const saved = await jobs.getSaved(conversationId, id);
		assert.equal(saved?.command, command);
		assert.equal(saved?.exitCode, 0);
		assert.ok(saved?.startedAt !== undefined && saved.finishedAt !== undefined);
		assert.equal(saved.finishedAt >= saved.startedAt, true);
		assert.equal(jobs.outputSnapshot(conversationId, id), '保留输出\n');
		return id;
	};
	const original = await finish(owner);
	for (let count = 0; count < 32; count++) await finish(other);
	assert.equal(jobs.get(owner, original), undefined);
	assert.equal((await jobs.getSaved(owner, original))?.content, '已结束');
	assert.deepEqual(jobs.listUnread(owner), [{ id: original, status: 'success' }]);
	assert.equal(jobs.listUnread(other).length, 32);
	let readSaved = false;
	const marking = jobs.markRead(owner, original).then(() => { readSaved = true; });
	await jobs.dispose();
	assert.equal(readSaved, true);
	await marking;
	const reopened = new ShellJobs(store.shellJobHistory);
	t.after(() => reopened.dispose());
	assert.equal((await reopened.listSaved(owner))[0]?.content, '已结束');
	assert.deepEqual(reopened.listUnread(owner), []);
	await reopened.listSaved(other);
	assert.equal(reopened.listUnread(other).length, 32);
});

void test('a full background queue leaves an existing command in the foreground', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const jobs = new ShellJobs();
	t.after(() => jobs.dispose());
	for (let i = 0; i < 8; i++) {
		jobs.start('busy', 'Bash', captureShellOutput(), (signal) => new Promise((resolve) => {
			signal.addEventListener('abort', () => resolve({ content: '已停止', shellStatus: 'stopped' }), { once: true });
		}));
	}
	let finish!: () => void;
	const result = new Promise<{ content: string; shellStatus: 'success' }>((resolve) => {
		finish = () => resolve({ content: '原命令结束', shellStatus: 'success' });
	});
	const foreground = jobs.waitInForeground('pending', 'Bash', captureShellOutput(), new AbortController().signal,
		() => ({ result, isRunning: () => true }));
	t.mock.timers.tick(FOREGROUND_WAIT_MS);
	assert.deepEqual(jobs.list('pending'), []);
	finish();
	assert.deepEqual(await foreground, await result);
});

void test('a foreground command with no free slot is timed out at its wait deadline', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const jobs = new ShellJobs();
	t.after(() => jobs.dispose());
	for (let i = 0; i < 8; i++) {
		jobs.start('busy', 'Bash', captureShellOutput(), (signal) => new Promise((resolve) => {
			signal.addEventListener('abort', () => resolve({ content: '已停止', shellStatus: 'stopped' }), { once: true });
		}));
	}
	const foreground = jobs.waitInForeground('pending', 'Bash', captureShellOutput(), new AbortController().signal,
		(signal) => ({
			isRunning: () => true,
			result: new Promise((resolve) => {
				signal.addEventListener('abort', () => resolve({ content: '命令已超时。', shellStatus: 'timed-out' }), { once: true });
			}),
		}), 'sleep 1', 100);
	t.mock.timers.tick(100);
	const result = await foreground;
	assert.ok(typeof result !== 'string');
	assert.equal(result.shellStatus, 'timed-out');
});

const longCommands = {
	Bash: [
		"printf '输出开头\\n'; printf '界%.0s' {1..5200}; printf '\\n输出末尾\\n'",
		"{ printf '错误开头\\n'; printf '错%.0s' {1..5200}; printf '\\n最后两行\\n最后一行\\n'; } >&2",
		'exit 7',
	],
	PowerShell: [
		"[Console]::WriteLine('输出开头'); [Console]::WriteLine(('界' * 5200)); [Console]::WriteLine('输出末尾')",
		"[Console]::Error.WriteLine('错误开头'); [Console]::Error.WriteLine(('错' * 5200))",
		"[Console]::Error.WriteLine('最后两行'); [Console]::Error.WriteLine('最后一行'); exit 7",
	],
};

for (const [name, commands] of Object.entries(longCommands)) {
	void test(`${name} preserves both ends of long stdout and stderr on failure`, { skip: !available(name) }, async (t) => {
		const { ctx } = await fixture(t);
		ctx.approve = async () => true;
		const result = await execute(ctx, name, { command: commands.join('; ') });
		assert.equal(result.shellStatus, 'failed', result.content);
		assert.equal(result.isError, true);
		assert.match(result.content, /exit status 7/);
		assert.match(result.content, /输出开头[\s\S]*middle of command output truncated[\s\S]*输出末尾/);
		assert.match(result.content, /错误开头[\s\S]*middle of command output truncated[\s\S]*最后两行\r?\n最后一行\s*$/);
		assert.equal(result.content.match(/middle of command output truncated/g)?.length, 2);
		assert.doesNotMatch(result.content, /�/);
		assert.ok(Buffer.byteLength(result.content) < 30_000);
	});
}

void test('Bash distinguishes a timeout from a failed launch', { skip: !available('Bash') }, async (t) => {
	const { ctx } = await fixture(t);
	ctx.approve = async () => true;
	const timedOut = await execute(ctx, 'Bash', { command: 'sleep 30', timeout: 100 });
	assert.equal(timedOut.shellStatus, 'timed-out', timedOut.content);
	assert.match(timedOut.content, /timed out/);

	const spawn = childProcess.spawn;
	const mock = t.mock.method(childProcess, 'spawn', () => spawn(join(ctx.cwd, 'missing-shell')));
	syncBuiltinESMExports();
	try {
		const result = await execute(ctx, 'Bash', { command: 'printf hello' });
		assert.equal(result.shellStatus, 'start-failed', result.content);
		assert.match(result.content, /failed to start.*\n.*ENOENT/);
	} finally {
		mock.mock.restore();
		syncBuiltinESMExports();
	}
});

void test('外置保存失败时明确记下全文丢失，而不是只写成功', () => {
	const text = '界'.repeat(60_000);
	// 没有可用的外置位置：全文留不住，必须显式标出来。
	const unbounded = boundToolResult(text, 'Bash', undefined);
	assert.equal(unbounded.spillFailed, true);
	assert.equal(unbounded.spill, undefined);
	assert.equal(unbounded.content, text);
	const bounded = boundToolResult(text, 'Bash', undefined, 2_000);
	assert.equal(bounded.spillFailed, true);
	assert.ok(bounded.content.length < text.length);
	assert.match(bounded.content, /Full output could not be saved/u);
});

void test('库根搜索默认避开插件记录和配置，保留显式授权路径，能列空目录并按页取证', async t => {
	const { ctx } = await fixture(t);
	ctx.task.request.refs = [];
	ctx.permissions = await createPermissionPolicy(ctx.cwd, ctx.app.vault.configDir, [], () => true, 'full-access');
	const privateRoot = scribeDataPaths(ctx.cwd).root;
	for (const dir of [join(ctx.cwd, '收件箱'), join(ctx.cwd, '项目/空目录'), join(ctx.cwd, ctx.app.vault.configDir), privateRoot]) {
		await mkdir(dir, { recursive: true });
	}
	for (const dir of [privateRoot, join(ctx.cwd, ctx.app.vault.configDir), join(ctx.cwd, '项目')]) {
		await writeFile(join(dir, 'test.log'), 'search-probe');
	}
	assert.equal((await execute(ctx, 'Grep', { pattern: 'search-probe' })).content, '项目/test.log');
	assert.equal((await execute(ctx, 'Glob', { pattern: '**/*.log' })).content, 'Found 1 file.\n项目/test.log');
	assert.match((await execute(ctx, 'Glob', { pattern: '.scribe-ai/*.log' })).content, /\.scribe-ai\/test.log/u);
	assert.match((await execute(ctx, 'Grep', { pattern: 'search-probe', path: privateRoot })).content, /\.scribe-ai\/test.log/u);
	ctx.task.request.refs = [{ path: privateRoot }];
	assert.match((await execute(ctx, 'Glob', { pattern: '*.log' })).content, /\.scribe-ai\/test.log/u);
	ctx.task.request.refs = [];
	const top = await execute(ctx, 'Glob', { pattern: '*', type: 'directory', recursive: false });
	assert.match(top.content, /Found 2 directories/u);
	assert.match(top.content, /收件箱/u);
	assert.doesNotMatch(top.content, /空目录/u);
	const pages: { paths?: string[]; nextOffset?: number; complete: boolean }[] = [];
	ctx.programmaticSearchPage = page => { pages.push(page); };
	for (let i = 0; i < 3; i++) await execute(ctx, 'Glob', { pattern: '*', type: 'directory', limit: 1, offset: i });
	assert.deepEqual(pages.map(page => page.nextOffset), [1, 2, undefined]);
	assert.deepEqual(pages.map(page => page.complete), [false, false, true]);
	assert.deepEqual(new Set(pages.flatMap(page => page.paths)), new Set(['收件箱', '项目', '项目/空目录']));
	assert((await execute(ctx, 'Glob', { pattern: '*', limit: 0 })).isError);
	assert.equal((await execute(ctx, 'Glob', { pattern: '项目/空目录/*' })).content, 'No matching files.');
	await writeFile(join(ctx.cwd, '项目/空目录/test.log'), 'nested');
	assert.match((await execute(ctx, 'Glob', { pattern: '项目/空目录/**', type: 'directory' })).content, /Only directory names were matched/u);
	assert.equal((await execute(ctx, 'Glob', { pattern: '项目/*.log', path: '.', recursive: false })).content, 'Found 1 file.\n项目/test.log');
	assert.equal((await execute(ctx, 'Glob', { pattern: '项目/**/*.log', recursive: false })).content, 'Found 1 file.\n项目/test.log');
	assert.equal((await execute(ctx, 'Glob', { pattern: '项目/空目录/*.log', recursive: false })).content, 'Found 1 file.\n项目/空目录/test.log');
	assert.equal((await execute(ctx, 'Glob', { pattern: '项目/*', type: 'directory', recursive: false })).content, 'Found 1 directory.\n项目/空目录');
});

void test('未启用后台支持时隐藏后台参数，旧调用可传 false，错误仍异步返回', async t => {
	const { ctx } = await fixture(t);
	const [command] = shellTools();
	assert.ok(command);
	assert.doesNotMatch(JSON.stringify(command.inputSchema), /run_in_background/u);
	const input = { command: 'echo ok', cwd: ' ', run_in_background: false, timeout: undefined };
	const rejected = command.prepare({ ...input, run_in_background: true }, ctx);
	assert.ok(rejected instanceof Promise);
	await assert.rejects(rejected, /Background execution unavailable/u);
	if (command.isAvailable?.()) await command.prepare(input, ctx);
	for (const bad of [{ timeout: 0 }, { timeout: 600001 }, { elevated: 1 }, { vault_write: 'yes' }, { command: 'echo \u202eX' }]) {
		await assert.rejects(async () => command.prepare({ ...input, ...bad }, ctx), /timeout|boolean|control characters/u);
	}
});

void test('模拟 PowerShell 解释器，先批准准确命令再编码执行，分别保留两个输出流与退出码', async t => {
	const { ctx } = await fixture(t);
	const originalAccess = fs.accessSync;
	const access = t.mock.method(fs, 'accessSync', (path: fs.PathLike, mode?: number) => {
		const file = typeof path === 'string' ? basename(path) : '';
		if (/^pwsh(?:\.exe)?$|^powershell\.exe$/iu.test(file)) return;
		if (/^bash(?:\.exe)?$/iu.test(file)) throw new Error('不提供 Bash');
		return originalAccess(path, mode);
	});
	const spawn = childProcess.spawn;
	const calls: string[][] = [];
	const mocked = t.mock.method(childProcess, 'spawn', (_binary: string, args: string[], options: childProcess.SpawnOptions) => {
		calls.push(args);
		// 只运行测试替身，不把工具提供的命令传给本机解释器。
		return spawn(process.execPath, ['-e', 'process.stdout.write("abc"); process.stderr.write("err"); process.exitCode=7'], options);
	});
	syncBuiltinESMExports();
	try {
		const command = 'Write-Output "第一行"\nWrite-Output "第二行"';
		const { executor: runner } = createToolLayer();
		ctx.permissions = { ...ctx.permissions, executionMode: 'ask' };
		const call = { id: 'ps', name: 'PowerShell', input: { command, timeout: 5_000 } };
		assert.equal(runner.concurrentCall?.(call, ctx), false);
		assert((await runner.execute(call, { ...ctx, approve: async () => false })).isError);
		assert.equal(calls.length, 0);
		const result = await runner.execute(call, { ...ctx, approve: async preview => {
			assert.equal(preview.after, command);
			assert.equal(preview.kind, 'shell');
			assert.equal(preview.humanRequired, true);
			return true;
		} });
		assert.equal(calls.length, 1, result.content);
		assert.deepEqual(calls[0]?.slice(0, -1), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
		assert.ok(Buffer.from(calls[0].at(-1)!, 'base64').toString('utf16le').endsWith(command));
		assert.equal(result.shellStatus, 'failed', result.content);
		assert.deepEqual([result.execution?.exitCode, result.execution?.stdoutBytes, result.execution?.stderrBytes], [7, 3, 3]);
		assert.match(result.content, /abc\nStandard error\nerr/u);
	} finally {
		mocked.mock.restore();
		access.mock.restore();
		syncBuiltinESMExports();
	}
});

void test('后台工具拒绝错误等待参数和越权停止，不提前消费增量输出', async t => {
	const { ctx } = await fixture(t);
	const layer = createToolLayer();
	const jobs = layer.shellJobs;
	t.after(() => jobs.dispose());
	const owner = ctx.task.request.conversationId;
	const stream = captureShellOutput();
	const id = jobs.start(owner, 'Bash', stream, async () => {
		stream.addStdout(Buffer.from('one'));
		return { content: 'finished', shellStatus: 'success' };
	}, 'fixture', 'worker-a');
	const run = (name: string, input: object, subagentId = 'worker-a') => layer.executor.execute(
		{ id: name, name, input: { job_id: ' ' + id + ' ', ...input } }, { ...ctx, subagentId });
	for (const extra of [{ wait_ms: -1 }, { wait_ms: 120001 }, { final: 0 }, { unexpected: 'private' }]) {
		const failed = await run('ShellJobOutput', extra);
		assert.ok(failed.isError);
		assert.doesNotMatch(failed.content, /private/u);
	}
	assert.ok((await run('ShellJobStop', {}, 'worker-b')).isError);
	assert.match((await run('ShellJobOutput', { final: true, wait_ms: 1000 })).content, /finished/u);
	assert.match((await run('ShellJobOutput', { wait_ms: undefined })).content, /one/u);
	assert.match((await run('ShellJobOutput', {})).content, /No new output/u);
});

void test('实际命令经计划适配后仍按授权范围放行，撤销或进入计划模式后不再命中', { skip: !installedShells.length }, async t => {
	const { ctx } = await fixture(t);
	const name = installedShells[0]!;
	const input = { command: 'echo scoped', elevated: true };
	const records: ApprovalRecord[] = [];
	let enabled = true;
	const forChat = (sideChat: boolean) => createRunContext(ctx.task, {
		cwd: ctx.cwd, model: { providerId: 'test', model: 'test' }, observer: {}, signal: ctx.signal,
	}, ctx.app.vault.configDir, () => true, sideChat, 'ask', (cwd, command, scope) => enabled
		&& records.some(record => record.outcome === 'always-allow' && record.rule && matchesCommand(record.rule, cwd, command, undefined, scope)));
	const run = await forChat(false);
	connectPlanRun(run, { append: async () => {}, readPlanDraft: async () => undefined,
		savePlanDraft: async () => assert.fail('unexpected draft') }, ctx.app.vault.configDir, () => true, () => true, () => {});
	ctx.permissions = run.permissions;
	ctx.recordApproval = async record => {
		assert.ok(isMainEntry(JSON.parse(JSON.stringify({ type: 'approval', taskId: ctx.task.id, approval: record }))));
		records.push(record);
	};
	ctx.approve = async () => ({ allow: true, remember: true });
	const first = await execute(ctx, name, input);
	assert.equal(first.isError, false, first.content);
	assert.equal(records.at(-1)?.rule?.scope?.shell, name);
	let asked = 0;
	ctx.approve = async () => { asked++; return false; };
	assert.equal((await execute(ctx, name, input)).isError, false);
	assert.equal(records.at(-1)?.outcome, 'pre-approved');
	assert.equal(asked, 0);
	const side = await forChat(true);
	const preview: ToolApproval = { title: name, target: ctx.cwd, kind: 'shell',
		after: input.command, commandScope: records[1]!.rule!.scope };
	assert.equal(side.permissions.isPreApproved?.(preview), true);
	assert.equal(side.permissions.isPreApproved?.({ ...preview, after: input.command + ' changed' }), false);
	for (const args of [{ ...input, run_in_background: true }, { ...input, timeout: 3000 }, { ...input, command: input.command + ' changed' }]) {
		assert.equal((await execute(ctx, name, args)).isError, true);
	}
	assert.equal(asked, 3);
	ctx.recordAudit = async row => {
		if (row.kind === 'tool' && row.phase === 'start') enabled = false;
	};
	const revoked = await execute(ctx, name, input);
	assert.equal(revoked.isError, true);
	assert.match(revoked.content, /permissions have changed/u);
	assert.equal(side.permissions.isPreApproved?.(preview), false);
	enabled = true;
	await run.plan!.enter();
	assert.equal(ctx.permissions.canCallTool(registry.find(name)!), false);
	assert.equal(ctx.permissions.isPreApproved?.(preview), false);
	assert.equal((await execute(ctx, name, input)).isError, true);
	assert.equal(asked, 3);
});

void test('前台命令退出后审计和首条变更记录失败，不改变退出码、不漏记其他变更', { skip: !available('Bash') }, async t => {
	const { ctx } = await fixture(t);
	ctx.permissions = await createPermissionPolicy(ctx.cwd, ctx.app.vault.configDir, [], () => true, 'full-access');
	const changes: string[] = [];
	const audits: import('../../types').ConversationAudit[] = [];
	ctx.recordFileChange = async change => {
		changes.push(change.path);
		if (changes.length === 1) throw new Error('PRIVATE_LOG');
	};
	ctx.recordAudit = row => {
		audits.push(row);
		if (row.kind === 'command') throw new Error('PRIVATE_LOG');
		return Promise.resolve();
	};
	for (const exit of [0, 7]) {
		audits.length = 0;
		changes.length = 0;
		const result = await execute(ctx, 'Bash', { command: `printf ${exit} > one.md; printf ${exit} > two.md; exit ${exit}` });
		assert.equal(result.isError, exit !== 0, result.content);
		assert.equal(result.shellStatus, exit === 0 ? 'success' : 'failed');
		assert.equal(result.execution?.exitCode, exit);
		assert.deepEqual(result.execution?.completionIssues, ['command-audit', 'file-change']);
		assert.deepEqual(changes.sort(), ['one.md', 'two.md']);
		assert.deepEqual(result.changedPaths?.sort(), changes);
		assert.equal(await readFile(join(ctx.cwd, 'two.md'), 'utf8'), String(exit));
		const end = audits.find(row => row.kind === 'tool' && row.phase === 'end');
		assert.ok(end && end.kind === 'tool');
		assert.equal(end.ok, !result.isError);
		assert.equal(end.code, result.shellStatus);
		assert.deepEqual(end.completionIssues, result.execution?.completionIssues);
		assert.doesNotMatch(JSON.stringify({ result, audits }), /PRIVATE_LOG/u);
	}
});

void test('只读沙箱的实际限制与命令、开始、结束及返回结果一致，仍然串行调度', { skip: !available('Bash') || !hasMacShellSandbox() }, async t => {
	const { ctx } = await fixture(t);
	ctx.permissions = await createPermissionPolicy(ctx.cwd, ctx.app.vault.configDir, [], () => true, 'ask');
	const records: Array<[boolean | undefined, boolean | undefined]> = [];
	ctx.recordAudit = async row => {
		if (row.kind === 'tool') records.push([row.readOnly, row.destructive]);
		if (row.kind === 'command') records.push([row.facts.readOnly, row.facts.destructive]);
	};
	const call = { id: 'read', name: 'Bash', input: { command: 'printf ok' } };
	assert.equal(executor.concurrentCall?.(call, ctx), false);
	const result = await executor.execute(call, ctx);
	assert.equal(result.isError, false, result.content);
	assert.equal(result.approvalId, undefined);
	records.push([result.execution?.readOnly, result.execution?.destructive]);
	assert.deepEqual(records, Array(4).fill([true, false]));
});

void test('后台命令完成后记录故障保留真实终态，查询显示独立警告', { skip: !available('Bash') }, async t => {
	const { ctx } = await fixture(t);
	const { executor, shellJobs } = createToolLayer();
	t.after(() => shellJobs.dispose());
	ctx.approve = async () => true;
	ctx.recordAudit = async row => { if (row.kind === 'command') throw new Error('PRIVATE_LOG'); };
	const start = await executor.execute({ id: 'start', name: 'Bash', input: {
		command: 'printf done', run_in_background: true,
	} }, ctx);
	assert.equal(start.isError, false, start.content);
	const owner = ctx.task.request.conversationId;
	const job = shellJobs.list(owner)[0]!;
	const output = await executor.execute({ id: 'check', name: 'ShellJobOutput', input: { job_id: job.id, final: true, wait_ms: 5000 } }, ctx);
	assert.equal(shellJobs.get(owner, job.id)?.status, 'success');
	assert.deepEqual(shellJobs.get(owner, job.id)?.execution?.completionIssues, ['command-audit']);
	assert.match(output.content, /succeeded.*\n.*incomplete.*\n.*done/su);
	assert.doesNotMatch(output.content, /PRIVATE_LOG/u);
});

for (const scenario of ['规则撤销', '自动审核后关闭', '人工重试后关闭', '收紧模式', '后台关闭', '替换目录', '工作区替换目录', '链接改向', '正常'] as const) {
	void test('命令扫描期间的最终裁决 ' + scenario, { skip: !available('Bash') }, async t => {
		const { ctx } = await fixture(t);
		const generic = scenario === '工作区替换目录';
		const cwd = join(ctx.cwd, 'work');
		const other = join(ctx.cwd, 'other');
		await mkdir(cwd);
		await mkdir(other);
		const link = join(ctx.cwd, 'alias');
		const redirect = scenario === '链接改向';
		if (redirect) await symlink(cwd, link, 'junction');
		if (generic) ctx.task.request.workspace = { mode: 'directory', path: ctx.cwd };
		let enabled = true;
		let rule = scenario === '规则撤销';
		let mode: 'auto-review' | 'full-access' | 'ask' = scenario === '收紧模式' ? 'full-access'
			: scenario === '自动审核后关闭' || scenario === '人工重试后关闭' ? 'auto-review' : 'ask';
		ctx.permissions = await createPermissionPolicy(ctx.cwd, 'plugin-config', [], () => enabled, () => mode, true, () => rule);
		ctx.recordFileChange = async () => {};
		let approvals = 0;
		ctx.approve = async (approval, identity, approvalId) => {
			approvals++;
			if (scenario === '人工重试后关闭' && !ctx.retryApproval) {
				ctx.retryApproval = { approval, identity: identity!, approvalId: approvalId! };
				return false;
			}
			return true;
		};
		const input = { command: 'printf original', cwd: redirect ? link : cwd, elevated: true, run_in_background: scenario === '后台关闭' };
		if (scenario === '人工重试后关闭') assert.ok((await execute(ctx, 'Bash', input)).isError);
		let scanned = false;
		const method = generic ? 'opendir' : 'readdir';
		const read = fs.promises[method];
		const intercept = t.mock.method(fs.promises, method, async (...args: unknown[]) => {
			if (args[0] === ctx.cwd && !scanned) {
				scanned = true;
				if (scenario.endsWith('替换目录')) {
					await fs.promises.rename(cwd, cwd + '-old');
					await mkdir(cwd);
				} else if (redirect) {
					await fs.promises.unlink(link);
					await symlink(other, link, 'junction');
				} else if (scenario === '规则撤销') rule = false;
				else if (scenario === '收紧模式') mode = 'ask';
				else if (scenario !== '正常') enabled = false;
			}
			return Reflect.apply(read, fs.promises, args) as ReturnType<typeof read>;
		});
		const spawn = t.mock.method(childProcess, 'spawn');
		syncBuiltinESMExports();
		try {
			const result = await execute(ctx, 'Bash', input);
			assert.ok(scanned, result.content);
			assert.equal(approvals, ['规则撤销', '收紧模式'].includes(scenario) ? 0 : scenario === '人工重试后关闭' ? 2 : 1);
			if (scenario === '正常') {
				assert.match(result.content, /original/u);
				assert.equal(spawn.mock.callCount(), 1);
			} else {
				assert.equal(spawn.mock.callCount(), 0, result.content);
				assert.ok(result.isError);
				assert.match(result.content, /directory|permissions|not authorized/u);
			}
		} finally {
			intercept.mock.restore();
			spawn.mock.restore();
			syncBuiltinESMExports();
		}
	});
}

void test('库外搜索范围包括默认引用与真实目标，显式库内查询仍可并发', async t => {
	const { ctx, outside } = await fixture(t);
	await writeFile(join(outside, 'item.md'), 'found');
	for (const mode of ['ask', 'full-access', 'auto-review'] as const) {
		ctx.permissions = await createPermissionPolicy(ctx.cwd, 'config', ctx.task.request.refs, () => true, mode);
		const pair = (path?: string) => ['Glob', 'Grep'].map(name => ({ id: name, name,
			input: { pattern: name === 'Glob' ? '*.md' : 'found', ...(path && { path }) } }));
		for (const path of [outside, undefined]) {
			const calls = pair(path);
			assert.equal(await executor.prepareConcurrentGroup!(calls, ctx), undefined);
			for (const call of calls) {
				const result = await executor.execute(call, ctx);
				assert.ok(result.execution?.impacts?.includes('outside-vault'));
				assert.match(result.content, /item.md/u);
			}
		}
		assert.ok(await executor.prepareConcurrentGroup!(pair(ctx.cwd), ctx));
	}
});
